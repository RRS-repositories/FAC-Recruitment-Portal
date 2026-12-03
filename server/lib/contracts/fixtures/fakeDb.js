/**
 * An in-memory stand-in for the three contract tables, answering exactly the
 * statements service.js sends. Not a SQL engine: each statement is matched
 * by shape, and an unrecognised one throws so a new query cannot slip past
 * the tests unmodelled.
 *
 * Transactions are modelled by snapshot: BEGIN copies the state, ROLLBACK
 * restores it. The real database's constraints and triggers are proven
 * separately against PostgreSQL; this is for the service's own logic.
 */

const clone = (v) => structuredClone(v);

export function fakeContractsDb() {
  let state = { contracts: [], events: [], evidence: [], seq: 0 };
  const log = [];
  let failOn = null;

  const find = (pred) => state.contracts.find(pred);
  const live = (c) => (c.status === 'sent' || c.status === 'viewed') && c.token_hash && new Date(c.token_expires_at) > new Date();

  async function query(sql, params = []) {
    const s = sql.replace(/\s+/g, ' ').trim();
    log.push({ sql: s, params });
    if (failOn && failOn.test(s)) throw new Error(`injected failure: ${failOn}`);

    if (/^SELECT 1 FROM recruit_contracts WHERE onboarding_id/.test(s)) {
      return { rows: state.contracts.filter((c) => c.onboarding_id === params[0] && ['sent', 'viewed'].includes(c.status)).map(() => ({ '?column?': 1 })) };
    }
    if (/^SELECT nextval/.test(s)) {
      state.seq += 1;
      return { rows: [{ id: String(state.seq) }] };
    }
    if (/^INSERT INTO recruit_contracts /.test(s)) {
      const [id, onboarding_id, template_key, template_version, template_sha256, fields, candidate_name, candidate_email,
        unsigned_pdf_key, unsigned_pdf_sha256, token_hash, token_expires_at, sent_by, sent_at] = params;
      if (onboarding_id && state.contracts.some((c) => c.onboarding_id === onboarding_id && ['sent', 'viewed'].includes(c.status))) {
        throw Object.assign(new Error('duplicate key'), { code: '23505', constraint: 'idx_recruit_contracts_one_live' });
      }
      const row = {
        id: String(id), onboarding_id, template_key, template_version, template_sha256, fields: JSON.parse(fields),
        candidate_name, candidate_email, status: 'sent', unsigned_pdf_key, unsigned_pdf_sha256,
        signed_pdf_key: null, signed_pdf_sha256: null, token_hash, token_expires_at: new Date(token_expires_at),
        sent_by, sent_at: new Date(sent_at), first_viewed_at: null, signed_at: null, withdrawn_at: null,
        withdrawn_by: null, withdraw_reason: null,
      };
      state.contracts.push(row);
      return { rows: [clone(row)] };
    }
    if (/^INSERT INTO recruit_contract_events \(contract_id, event, actor, actor_admin_id, detail\) SELECT id, \$2, 'manager', \$3, \$4::jsonb FROM recruit_contracts WHERE id = \$1$/.test(s)) {
      const [contract_id, event, actor_admin_id, detail] = params;
      if (!find((x) => x.id === String(contract_id))) return { rows: [] };
      state.events.push({ contract_id: String(contract_id), event, actor: 'manager', actor_admin_id, detail: detail && JSON.parse(detail) });
      return { rows: [] };
    }
    if (/^INSERT INTO recruit_contract_events \(contract_id, event, actor, detail\) VALUES \(\$1, \$2, 'system', \$3::jsonb\)$/.test(s)) {
      const [contract_id, event, detail] = params;
      state.events.push({ contract_id: String(contract_id), event, actor: 'system', actor_admin_id: null, detail: detail && JSON.parse(detail) });
      return { rows: [] };
    }
    // ── The sweeps ──
    const linkLive = (c) => c.token_hash && ['sent', 'viewed'].includes(c.status);
    const byExpiry = (a, b) => new Date(a.token_expires_at) - new Date(b.token_expires_at);
    if (/^SELECT id FROM recruit_contracts WHERE token_hash IS NOT NULL AND token_expires_at <= \$1 AND status IN \('sent', 'viewed'\) ORDER BY token_expires_at LIMIT \$2$/.test(s)) {
      const [now, limit] = params;
      return { rows: state.contracts.filter((c) => linkLive(c) && new Date(c.token_expires_at) <= new Date(now)).sort(byExpiry).slice(0, limit).map((c) => ({ id: c.id })) };
    }
    if (/^UPDATE recruit_contracts SET status = 'expired', expired_at = \$2, token_hash = NULL WHERE id = \$1 AND token_hash IS NOT NULL AND token_expires_at <= \$2 AND status IN \('sent', 'viewed'\) RETURNING \*$/.test(s)) {
      const [id, now] = params;
      const c = find((x) => x.id === String(id) && linkLive(x) && new Date(x.token_expires_at) <= new Date(now));
      if (!c) return { rows: [] };
      Object.assign(c, { status: 'expired', expired_at: new Date(now), token_hash: null });
      return { rows: [clone(c)] };
    }
    const remindable = (c, now, dueBy) => linkLive(c) && !c.reminder_sent_at
      && new Date(c.token_expires_at) > new Date(now) && new Date(c.token_expires_at) <= new Date(dueBy);
    if (/^SELECT id FROM recruit_contracts WHERE token_hash IS NOT NULL AND status IN \('sent', 'viewed'\) AND reminder_sent_at IS NULL AND token_expires_at > \$1 AND token_expires_at <= \$2 ORDER BY token_expires_at LIMIT \$3$/.test(s)) {
      const [now, dueBy, limit] = params;
      return { rows: state.contracts.filter((c) => remindable(c, now, dueBy)).sort(byExpiry).slice(0, limit).map((c) => ({ id: c.id })) };
    }
    if (/^UPDATE recruit_contracts SET reminder_sent_at = \$2 WHERE id = \$1 AND token_hash IS NOT NULL AND status IN \('sent', 'viewed'\) AND reminder_sent_at IS NULL AND token_expires_at > \$2 AND token_expires_at <= \$3 RETURNING \*$/.test(s)) {
      const [id, now, dueBy] = params;
      const c = find((x) => x.id === String(id) && remindable(x, now, dueBy));
      if (!c) return { rows: [] };
      c.reminder_sent_at = new Date(now);
      return { rows: [clone(c)] };
    }
    if (/^INSERT INTO recruit_contract_events \(contract_id, event, actor, actor_admin_id, detail\)/.test(s)) {
      const [contract_id, event, actor, actor_admin_id, detail] = params;
      if ((actor === 'manager') !== (actor_admin_id !== null)) throw new Error('check violation: manager_named');
      state.events.push({ contract_id: String(contract_id), event, actor, actor_admin_id, detail: detail && JSON.parse(detail) });
      return { rows: [] };
    }
    if (/^SELECT \* FROM recruit_contracts WHERE token_hash = \$1$/.test(s)) {
      const c = find((x) => x.token_hash === params[0]);
      return { rows: c ? [clone(c)] : [] };
    }
    if (/FROM recruit_contract_evidence e JOIN recruit_contracts c/.test(s)) {
      const e = state.evidence.find((x) => x.token_sha256 === params[0]);
      const c = e && find((x) => x.id === e.contract_id && x.status === 'signed');
      return { rows: c ? [{ id: c.id, signed_at: c.signed_at }] : [] };
    }
    if (/^WITH moved AS \( UPDATE recruit_contracts SET status = 'viewed'/.test(s)) {
      const c = find((x) => x.id === String(params[0]) && x.status === 'sent' && x.token_hash === params[1] && live(x));
      if (!c) return { rows: [] };
      c.status = 'viewed';
      c.first_viewed_at = new Date();
      state.events.push({ contract_id: c.id, event: 'viewed', actor: 'candidate', actor_admin_id: null, detail: null });
      return { rows: [{ first_viewed_at: c.first_viewed_at }] };
    }
    if (/^SELECT \* FROM recruit_contracts WHERE id = \$1 FOR UPDATE$/.test(s)) {
      const c = find((x) => x.id === String(params[0]));
      return { rows: c ? [clone(c)] : [] };
    }
    if (/^INSERT INTO recruit_contract_evidence/.test(s)) {
      const [contract_id, signed_at, client_ip, user_agent, token_sha256, sent_to_email, sent_at, template_version,
        template_sha256, unsigned_sha256, document_sha256, document_key, signature_sha256, signature_key, consent_text, meta] = params;
      if (state.evidence.some((e) => e.token_sha256 === token_sha256 || e.contract_id === String(contract_id))) {
        throw Object.assign(new Error('duplicate key'), { code: '23505' });
      }
      const row = {
        id: String(state.evidence.length + 1), contract_id: String(contract_id), signed_at, client_ip, user_agent, token_sha256,
        sent_to_email, sent_at, template_version, template_sha256, unsigned_sha256, document_sha256, document_key,
        signature_sha256, signature_key, consent_text, meta: JSON.parse(meta),
      };
      state.evidence.push(row);
      return { rows: [{ id: row.id }] };
    }
    if (/^UPDATE recruit_contracts SET status = 'signed'/.test(s)) {
      const [id, signedAt, key, sha, hash, downloadHash, downloadExpires] = params;
      const c = find((x) => x.id === String(id) && x.token_hash === hash && live(x));
      if (!c) return { rows: [] };
      Object.assign(c, {
        status: 'signed', signed_at: signedAt, signed_pdf_key: key, signed_pdf_sha256: sha, token_hash: null,
        download_token_hash: downloadHash, download_token_expires_at: new Date(downloadExpires),
      });
      return { rows: [clone(c)] };
    }
    if (/^UPDATE recruit_contracts SET status = 'withdrawn'/.test(s)) {
      const [id, adminId, reason] = params;
      const c = find((x) => x.id === String(id));
      Object.assign(c, { status: 'withdrawn', withdrawn_at: new Date(), withdrawn_by: adminId, withdraw_reason: reason, token_hash: null });
      return { rows: [clone(c)] };
    }
    if (/^UPDATE recruit_contracts SET token_hash = \$2, token_expires_at = \$3, reminder_sent_at = NULL WHERE id = \$1 RETURNING \*$/.test(s)) {
      const [id, hash, expiresAt] = params;
      const c = find((x) => x.id === String(id));
      if (!c) return { rows: [] };
      Object.assign(c, { token_hash: hash, token_expires_at: new Date(expiresAt), reminder_sent_at: null });
      return { rows: [clone(c)] };
    }
    if (/^SELECT id, download_token_hash, download_token_expires_at, signed_pdf_key, signed_pdf_sha256 FROM recruit_contracts WHERE download_token_hash = \$1 AND status = 'signed'$/.test(s)) {
      const c = find((x) => x.download_token_hash === params[0] && x.status === 'signed');
      return { rows: c ? [clone(c)] : [] };
    }
    if (/^SELECT c\.id, c\.unsigned_pdf_key/.test(s)) {
      const c = find((x) => x.id === String(params[0]));
      if (!c) return { rows: [] };
      const e = state.evidence.find((x) => x.contract_id === c.id);
      return { rows: [{ ...clone(c), signature_key: e?.signature_key ?? null, signature_sha256: e?.signature_sha256 ?? null }] };
    }
    throw new Error(`fakeContractsDb: unmodelled statement: ${s.slice(0, 120)}`);
  }

  function client() {
    let snapshot = null;
    return {
      async query(sql, params) {
        const s = sql.trim();
        if (s === 'BEGIN') { snapshot = clone(state); return { rows: [] }; }
        if (s === 'COMMIT') { snapshot = null; return { rows: [] }; }
        if (s === 'ROLLBACK') { if (snapshot) state = snapshot; snapshot = null; return { rows: [] }; }
        return query(sql, params);
      },
      release() {},
    };
  }

  return {
    query,
    connect: async () => client(),
    log,
    get state() { return state; },
    /** Make the next statements matching `re` throw (null to stop). */
    failOn(re) { failOn = re; },
    /** Edit a stored row directly, as a test's "something changed meanwhile". */
    poke(id, patch) { Object.assign(find((x) => x.id === String(id)), patch); },
  };
}
