/** Tiny psql replacement using node_modules/pg. Usage: node dbq.js "SELECT ..." */
const { Client } = require("pg");
(async () => {
  const sql = process.argv[2];
  const c = new Client({
    connectionString:
      process.env.TEST_DB_URL ||
      "postgresql://postgres:postgres@localhost:5433/guruvayur_test",
  });
  await c.connect();
  const r = await c.query(sql);
  if (r.rows.length === 0) console.log("");
  else if (r.rows.length === 1 && Object.keys(r.rows[0]).length === 1)
    console.log(Object.values(r.rows[0])[0]);
  else r.rows.forEach((row) => console.log(JSON.stringify(row)));
  await c.end();
})().catch((e) => {
  console.error("DBQ_FAIL:", e.message);
  process.exit(1);
});
