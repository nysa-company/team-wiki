// Database write tools. Each call is ONE write for the rate limit, whatever the number of rows.
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import * as z from 'zod';
import { COLUMN_TYPES, VIEW_TYPES } from '../wikiapp/databases.ts';
import type { DatabaseBackend } from '../wikiapp/databases.ts';
import type { Actor, WikiBackend } from './tools.ts';
import { tr } from '../i18n.ts';

type Gate = (tool: string, admin: boolean, run: (actor: Actor, args: any) => any) => (args: any, extra: any) => Promise<any>;

const tipo = z.enum(Object.keys(COLUMN_TYPES) as [keyof typeof COLUMN_TYPES, ...(keyof typeof COLUMN_TYPES)[]]);
const columna = z.object({ nombre: z.string().min(1).max(200), tipo, opciones: z.array(z.string().min(1).max(200)).max(100).optional(), base: z.string().min(1).max(100).optional().describe(tr('relacion: id de la base a la que apunta')), formula: z.string().min(1).max(2000).optional().describe(tr('formula: p. ej. prop("Monto") * 2, if(prop("Listo"), "Sí", "No"), concat(...)')) });
const celda = z.union([z.string().max(20_000), z.number(), z.boolean(), z.null(), z.array(z.string().max(200)).max(500)]);
const celdas = z.record(z.string(), celda);
const w = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;
const CELDAS = tr('Las celdas van por NOMBRE de columna: texto/url/persona → texto; número → número; fecha → "AAAA-MM-DD"; casilla → true/false; selección → texto de la opción; multiselección → lista de textos; correo/teléfono → texto; archivos y relación → lista de ids; null vacía la celda. Las fórmulas no se pueden escribir.');

export function registerDatabaseTools(server: McpServer, { write, backend }: { write: Gate; backend: WikiBackend }): void {
  const db = (): DatabaseBackend => { if (!backend.db) throw new Error(tr('Las bases de datos no están disponibles en este servidor.')); return backend.db; };
  /** Lock on the page that holds the database, same key as editar_pagina. */
  const lockOn = async (id: string, actor: Actor) => `doc:${await db().pageOf(id, actor)}`;

  server.registerTool('crear_base', {
    title: tr('Crear una base de datos'),
    description: tr('Crea una base de datos (tabla) dentro de una página y la inserta en su contenido. La primera columna (o la de tipo titulo) es el nombre de cada fila. Tipos: {0}. {1} Hasta 100 filas. despuesDe = id de un bloque de la página (ver ⟦bloque <id> …⟧ en leer_pagina) o "final" (por defecto).', Object.keys(COLUMN_TYPES).join(', '), CELDAS),
    inputSchema: {
      docId: z.string().min(1).max(100), titulo: z.string().max(500), columnas: z.array(columna).min(1).max(50),
      filas: z.array(celdas).max(100).optional(), despuesDe: z.string().max(100).optional(),
    },
    annotations: w,
  }, write('crear_base', false, (actor, a) => ({
    lockKey: `doc:${a.docId}`,
    exec: () => db().create({ docId: a.docId, title: a.titulo, columns: a.columnas, rows: a.filas, after: a.despuesDe, actor }),
  })));

  server.registerTool('editar_base', {
    title: tr('Editar la estructura de una base'),
    description: tr('Cambia el título, las columnas, las opciones de selección o la vista de una base (id de la base: ver leer_pagina). Los cambios: titulo; agregarColumnas [{nombre,tipo,opciones?,base?,formula?}]; renombrarColumnas [{de,a}]; quitarColumnas [nombre] (los datos no se borran: revertir los recupera); opciones [{columna, agregar?, renombrar?[{de,a}]}]; vista {tipo: tabla|tablero|galeria|lista|calendario, agruparPor?: columna de selección (tablero), fecha?: columna de fecha (calendario)}.'),
    inputSchema: {
      id: z.string().min(1).max(100),
      cambios: z.object({
        titulo: z.string().max(500).optional(),
        agregarColumnas: z.array(columna).max(50).optional(),
        renombrarColumnas: z.array(z.object({ de: z.string(), a: z.string().min(1).max(200) })).max(50).optional(),
        quitarColumnas: z.array(z.string()).max(50).optional(),
        opciones: z.array(z.object({ columna: z.string(), agregar: z.array(z.string().min(1).max(200)).max(100).optional(), renombrar: z.array(z.object({ de: z.string(), a: z.string().min(1).max(200) })).max(100).optional() })).max(50).optional(),
        vista: z.object({ tipo: z.enum(Object.keys(VIEW_TYPES) as [keyof typeof VIEW_TYPES, ...(keyof typeof VIEW_TYPES)[]]), agruparPor: z.string().optional(), fecha: z.string().optional() }).optional(),
      }),
    },
    annotations: { ...w, destructiveHint: true },
  }, write('editar_base', false, async (actor, a) => ({ lockKey: await lockOn(a.id, actor), exec: () => db().edit({ id: a.id, changes: a.cambios, actor }) })));

  server.registerTool('agregar_filas', {
    title: tr('Agregar filas a una base'),
    description: tr('Agrega hasta 100 filas a una base. {0} Si una opción de selección no existe da error con las válidas; con crearOpciones: true la crea. despuesDe = id de una fila (por defecto al final). Todo o nada: si una fila no es válida no se agrega ninguna.', CELDAS),
    inputSchema: { id: z.string().min(1).max(100), filas: z.array(celdas).min(1).max(100), despuesDe: z.string().max(100).optional(), crearOpciones: z.boolean().default(false) },
    annotations: w,
  }, write('agregar_filas', false, async (actor, a) => ({ lockKey: await lockOn(a.id, actor), exec: () => db().addRows({ id: a.id, rows: a.filas, afterId: a.despuesDe, createOptions: a.crearOpciones, actor }) })));

  server.registerTool('editar_filas', {
    title: tr('Editar filas de una base'),
    description: tr('Cambia celdas de filas existentes (id de fila: ver leer_base / leer_pagina). Solo se tocan las celdas indicadas. {0}', CELDAS),
    inputSchema: { id: z.string().min(1).max(100), cambios: z.array(z.object({ filaId: z.string().min(1), celdas })).min(1).max(100), crearOpciones: z.boolean().default(false) },
    annotations: { ...w, destructiveHint: true },
  }, write('editar_filas', false, async (actor, a) => ({
    lockKey: await lockOn(a.id, actor),
    exec: () => db().editRows({ id: a.id, changes: a.cambios.map((c: any) => ({ rowId: c.filaId, cells: c.celdas })), createOptions: a.crearOpciones, actor }),
  })));

  server.registerTool('borrar_filas', {
    title: tr('Borrar filas de una base'),
    description: tr('Manda filas a la papelera (no es definitivo): revertir las recupera.'),
    inputSchema: { id: z.string().min(1).max(100), filaIds: z.array(z.string().min(1)).min(1).max(100) },
    annotations: { ...w, destructiveHint: true },
  }, write('borrar_filas', false, async (actor, a) => ({ lockKey: await lockOn(a.id, actor), exec: () => db().deleteRows({ id: a.id, rowIds: a.filaIds, actor }) })));
}
