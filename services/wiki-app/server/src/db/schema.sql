create table if not exists pages (
  id text primary key,
  parent_id text null references pages(id),
  sort double precision not null default 0,
  title text not null default '',
  icon text not null default '',
  props jsonb not null default '{}',
  content jsonb not null default '[]',
  locked boolean not null default false,
  version int not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  updated_by text not null default '',
  deleted_at timestamptz null,
  source text null,
  search_text text not null default ''
);
alter table pages add column if not exists deleted_by text null;
create index if not exists pages_parent_idx on pages (parent_id);

create table if not exists page_versions (
  page_id text not null,
  version int not null,
  title text not null,
  icon text not null,
  props jsonb not null,
  content jsonb not null,
  "at" timestamptz not null,
  "by" text not null,
  primary key (page_id, version)
);

create table if not exists databases (
  id text primary key,
  page_id text not null references pages(id),
  title text not null default '',
  columns jsonb not null,
  views jsonb not null,
  version int not null default 1,
  updated_at timestamptz not null default now(),
  updated_by text not null default ''
);
create index if not exists databases_page_idx on databases (page_id);

create table if not exists db_rows (
  id text primary key,
  database_id text not null references databases(id),
  sort double precision not null default 0,
  cells jsonb not null default '{}',
  icon text not null default '',
  content jsonb not null default '[]',
  version int not null default 1,
  updated_at timestamptz not null default now(),
  updated_by text not null default '',
  deleted_at timestamptz null
);
create index if not exists db_rows_db_idx on db_rows (database_id);

create table if not exists files (
  id text primary key,
  source text not null check (source in ('affine', 'upload')),
  content_type text null,
  data bytea null,
  page_id text null,
  created_at timestamptz not null default now()
);

alter table page_versions add column if not exists saved_at timestamptz not null default now();

create table if not exists members (
  email text primary key,
  role text not null check (role in ('editor', 'admin')),
  added_by text null,
  added_at timestamptz not null default now()
);
alter table pages add column if not exists restricted boolean not null default false;
alter table pages add column if not exists allowed text[] not null default '{}';
alter table db_rows add column if not exists search_text text null;
alter table files add column if not exists name text null;

create table if not exists app_meta (key text primary key, value text not null);

-- ── Notion-like page access (dic 2026). `restricted`/`allowed` stay as they were (reversible); `access` decides now.
alter table pages add column if not exists access jsonb null;
create table if not exists groups (id text primary key, name text not null unique, created_by text null, created_at timestamptz not null default now());
create table if not exists group_members (
  group_id text not null references groups(id) on delete cascade,
  email text not null,
  added_by text null,
  added_at timestamptz not null default now(),
  primary key (group_id, email)
);
create index if not exists group_members_email on group_members (email);
create table if not exists access_log (id bigserial primary key, "at" timestamptz not null default now(), "by" text not null, page_id text not null, before jsonb null, after jsonb null);
create index if not exists access_log_page on access_log (page_id, id desc);
insert into groups (id, name) values ('editores', 'Editores') on conflict do nothing;
-- once: editors become the Editores group; restricted pages become "everyone: no access" + their emails
do $$ begin
  if not exists (select 1 from app_meta where key = 'access_v2') then
    insert into group_members (group_id, email, added_by) select 'editores', email, added_by from members where role = 'editor' on conflict do nothing;
    delete from members where role = 'editor';
    update pages set access = jsonb_build_object('everyone', 'none', 'grants', coalesce((
      select jsonb_agg(jsonb_build_object('type', 'user', 'id', e, 'level',
        case when exists (select 1 from group_members g where g.group_id = 'editores' and g.email = e) then 'edit' else 'view' end))
      from unnest(allowed) e), '[]'::jsonb))
    where restricted and access is null;
    insert into app_meta (key, value) values ('access_v2', now()::text);
  end if;
end $$;

-- ── dic 2026: templates, full width, linked views, synced blocks, comments
alter table pages add column if not exists template boolean not null default false;
alter table pages add column if not exists full_width boolean not null default false;
alter table db_rows add column if not exists template boolean not null default false;
alter table databases add column if not exists default_template text null;
create table if not exists synced_blocks (
  id text primary key,
  page_id text not null references pages(id),
  content jsonb not null default '[]',
  version int not null default 1,
  updated_at timestamptz not null default now(),
  updated_by text not null default ''
);
create index if not exists synced_blocks_page_idx on synced_blocks (page_id);
create table if not exists feedback (
  id bigserial primary key,
  kind text not null check (kind in ('page', 'connector', 'search')),
  page_id text null references pages(id),
  tool text null,
  text text not null,
  "by" text null,
  times int not null default 1,
  "at" timestamptz not null default now(),
  resolved_at timestamptz null,
  resolved_by text null
);
create index if not exists feedback_page_idx on feedback (page_id);
create unique index if not exists feedback_open_search on feedback (text) where kind = 'search' and resolved_at is null;
