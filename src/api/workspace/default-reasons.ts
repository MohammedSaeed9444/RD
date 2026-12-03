import { uuidv7 } from '../common/crypto';
import { Tx } from '../db/db.service';

/** Every new workspace starts with these; admins rename, add or delete them in Settings. */
export const DEFAULT_CONTACT_REASONS = ['Technical problem', 'Account or sign-in issue', 'General question'];

export async function addDefaultContactReasons(tx: Tx, workspaceId: string) {
  for (const name of DEFAULT_CONTACT_REASONS) {
    await tx.query('insert into contact_reasons (id, workspace_id, name) values ($1, $2, $3)', [uuidv7(), workspaceId, name]);
  }
}
