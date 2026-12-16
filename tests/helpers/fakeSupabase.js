// Supabase falso em memória para os testes do server (sem rede).
// Cobre só o que o server usa: from().select/insert/update/upsert/delete com filtros
// eq/neq/in/lt/lte/gt/gte/is/or(null-ou-lt), order, limit, single, maybeSingle; rpc; auth.getUser.

let seq = 0;
const newId = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;

function createFakeSupabase({ tables = {}, users = {}, rpc = {}, hooks = {} } = {}) {
    const db = {};
    for (const [name, rows] of Object.entries(tables)) db[name] = rows.map((r) => ({ ...r }));
    const log = [];

    function table(name) {
        if (!db[name]) db[name] = [];
        return db[name];
    }

    function builder(name) {
        const state = { op: 'select', filters: [], order: [], limit: null, values: null, returning: false, single: null, onConflict: null };

        const matches = (row) => state.filters.every((f) => f(row));
        const pick = (row) => ({ ...row });

        function run() {
            const rows = table(name);
            let result;
            let error = null;
            try {
                if (state.op === 'select') {
                    result = rows.filter(matches).map(pick);
                } else if (state.op === 'insert') {
                    const list = Array.isArray(state.values) ? state.values : [state.values];
                    result = [];
                    for (const v of list) {
                        const row = { id: newId(), created_at: new Date().toISOString(), ...v };
                        if (hooks.beforeInsert?.[name]) hooks.beforeInsert[name](row, db);
                        rows.push(row);
                        result.push(pick(row));
                    }
                } else if (state.op === 'upsert') {
                    const list = Array.isArray(state.values) ? state.values : [state.values];
                    const keys = (state.onConflict || 'id').split(',').map((k) => k.trim());
                    result = [];
                    for (const v of list) {
                        const found = rows.find((r) => keys.every((k) => r[k] === v[k]));
                        if (found) Object.assign(found, v);
                        else rows.push({ ...v });
                        result.push(pick(found || v));
                    }
                } else if (state.op === 'update') {
                    result = [];
                    for (const r of rows.filter(matches)) {
                        Object.assign(r, state.values);
                        result.push(pick(r));
                    }
                } else if (state.op === 'delete') {
                    result = rows.filter(matches).map(pick);
                    db[name] = rows.filter((r) => !matches(r));
                    if (hooks.afterDelete?.[name]) for (const r of result) hooks.afterDelete[name](r, db);
                }
            } catch (err) {
                return { data: null, error: { message: err.message, code: err.code || 'P0001' } };
            }

            for (const [col, asc] of state.order) {
                result.sort((a, b) => (a[col] < b[col] ? -1 : a[col] > b[col] ? 1 : 0) * (asc ? 1 : -1));
            }
            if (state.limit != null) result = result.slice(0, state.limit);
            log.push({ table: name, op: state.op, values: state.values, count: result.length });

            if (state.single) {
                if (result.length === 1) return { data: result[0], error };
                if (result.length === 0 && state.single === 'maybe') return { data: null, error };
                return { data: null, error: { message: `esperava 1 linha, veio ${result.length}`, code: 'PGRST116' } };
            }
            if (state.op !== 'select' && !state.returning) return { data: null, error };
            return { data: result, error };
        }

        const api = {
            select() { if (state.op !== 'select') state.returning = true; return api; },
            insert(values) { state.op = 'insert'; state.values = values; return api; },
            upsert(values, opts = {}) { state.op = 'upsert'; state.values = values; state.onConflict = opts.onConflict; return api; },
            update(values) { state.op = 'update'; state.values = values; return api; },
            delete() { state.op = 'delete'; return api; },
            eq(c, v) { state.filters.push((r) => r[c] === v); return api; },
            neq(c, v) { state.filters.push((r) => r[c] !== v); return api; },
            in(c, vs) { state.filters.push((r) => vs.includes(r[c])); return api; },
            lt(c, v) { state.filters.push((r) => r[c] != null && r[c] < v); return api; },
            lte(c, v) { state.filters.push((r) => r[c] != null && r[c] <= v); return api; },
            gt(c, v) { state.filters.push((r) => r[c] != null && r[c] > v); return api; },
            gte(c, v) { state.filters.push((r) => r[c] != null && r[c] >= v); return api; },
            is(c, v) { state.filters.push((r) => (r[c] ?? null) === v); return api; },
            // Suporta só o padrão usado no server: "col.is.null,col.lt.<valor>"
            or(expr) {
                const parts = expr.split(',').map((p) => p.split('.'));
                state.filters.push((r) => parts.some(([c, op, ...rest]) => {
                    const v = rest.join('.');
                    if (op === 'is' && v === 'null') return r[c] == null;
                    if (op === 'lt') return r[c] != null && r[c] < v;
                    throw new Error(`or() não suportado: ${expr}`);
                }));
                return api;
            },
            order(c, opts = {}) { state.order.push([c, opts.ascending !== false]); return api; },
            limit(n) { state.limit = n; return api; },
            single() { state.single = 'one'; return Promise.resolve(run()); },
            maybeSingle() { state.single = 'maybe'; return Promise.resolve(run()); },
            then(resolve, reject) { return Promise.resolve(run()).then(resolve, reject); },
        };
        return api;
    }

    const client = {
        db,
        log,
        from: (name) => builder(name),
        rpc: async (fn, args) => {
            log.push({ rpc: fn, args });
            if (!rpc[fn]) return { data: null, error: { message: `rpc ${fn} não simulada` } };
            try {
                return { data: await rpc[fn](args, db), error: null };
            } catch (err) {
                return { data: null, error: { message: err.message } };
            }
        },
        auth: {
            getUser: async (token) => {
                const user = users[token];
                if (user) return { data: { user }, error: null };
                return { data: { user: null }, error: { message: 'invalid JWT', status: 401 } };
            },
        },
    };
    return client;
}

module.exports = { createFakeSupabase };
