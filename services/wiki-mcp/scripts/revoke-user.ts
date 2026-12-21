// Usage: DATA_DIR=... node scripts/revoke-user.ts person@example.com
import { Store } from '../src/db/store.ts';

const email = process.argv[2];
if (!email || !process.env.DATA_DIR) {
  console.error('usage: DATA_DIR=<dir> node scripts/revoke-user.ts <email>');
  process.exit(2);
}
const store = Store.open(process.env.DATA_DIR);
console.log(`revoked ${store.revokeUser(email)} tokens for ${email}`);
store.close();
