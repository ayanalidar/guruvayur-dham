/**
 * Boots a throwaway embedded PostgreSQL (port 5433) for end-to-end testing
 * of the booking/payment flow against a REAL Postgres - same engine family
 * as production (Neon).
 */
const EmbeddedPostgres = require("embedded-postgres").default;

(async () => {
  const pg = new EmbeddedPostgres({
    databaseDir: "/tmp/epg-data",
    user: "postgres",
    password: "postgres",
    port: 5433,
    persistent: false,
  });
  await pg.initialise();
  await pg.start();
  await pg.createDatabase("guruvayur_test");
  console.log("PG_READY on 5433");
  // Keep process alive - server keeps running
  setInterval(() => {}, 60000);
})().catch((e) => {
  console.error("PG_FAIL:", e.message);
  process.exit(1);
});
