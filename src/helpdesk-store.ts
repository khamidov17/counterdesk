import { fail } from './helpdesk-domain.ts';
import type { Approval } from './helpdesk-domain.ts';
import type { Queryable } from './db.ts';

// SQL shared by the roles that touch approvals and notes. Row-level security scopes every statement to the
// transaction's tenant; the explicit tenant_id on writes is checked against it by the policies' WITH CHECK.

export async function getApproval(c: Queryable, id: string, forUpdate = false): Promise<Approval> {
  const { rows } = await c.query(
    'SELECT data FROM approvals WHERE id=$1' + (forUpdate ? ' FOR UPDATE' : ''),
    [id],
  );
  return rows[0] ? (rows[0].data as Approval) : fail(404, 'not_found', 'Approval not found.');
}

export async function listApprovals(c: Queryable, ticketId?: string): Promise<Approval[]> {
  const { rows } =
    ticketId === undefined
      ? await c.query('SELECT data FROM approvals ORDER BY seq')
      : await c.query('SELECT data FROM approvals WHERE ticket=$1 ORDER BY seq', [ticketId]);
  return rows.map((row) => row.data as Approval);
}

export async function insertApproval(c: Queryable, tenantId: string, a: Approval): Promise<Approval> {
  await c.query('INSERT INTO approvals(tenant_id,id,ticket,data) VALUES($1,$2,$3,$4)', [
    tenantId,
    a.id,
    a.ticketId,
    JSON.stringify(a),
  ]);
  return a;
}

export async function updateApproval(c: Queryable, a: Approval): Promise<Approval> {
  await c.query('UPDATE approvals SET data=$1 WHERE id=$2', [JSON.stringify(a), a.id]);
  return a;
}

export async function addNote(c: Queryable, tenantId: string, ticket: string, body: string) {
  await c.query('INSERT INTO notes(tenant_id,ticket,body) VALUES($1,$2,$3)', [tenantId, ticket, body]);
}
