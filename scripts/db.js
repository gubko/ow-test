// Print what is in the SQLite database.  Run: npm run db
import { query } from '../src/services/db.js';

console.log('\n=== proposals ===');
console.table(query(`SELECT rfp_id, status, accepted_via, lanes_total, lanes_served, ROUND(total_value_usd) AS total_usd,
  substr(sent_at,1,16) AS sent, substr(accepted_at,1,16) AS accepted, substr(kickoff_start,1,16) AS kickoff_utc FROM proposals ORDER BY updated_at DESC`));

const latest = query('SELECT rfp_id FROM proposals ORDER BY updated_at DESC LIMIT 1')[0];
if (latest) {
  console.log(`\n=== proposal_lanes (${latest.rfp_id}, first 8) ===`);
  console.table(query(`SELECT lane_id, origin||'→'||destination AS od, served, routing_status AS status, route, transit_days AS days,
    services_not_fulfilled AS missing, price_per_ton_usd AS usd_t FROM proposal_lanes WHERE rfp_id=? ORDER BY lane_id LIMIT 8`, latest.rfp_id));
  console.log('\n=== lanes by status ===');
  console.table(query(`SELECT routing_status, COUNT(*) n, ROUND(SUM(est_total_usd)) usd FROM proposal_lanes WHERE rfp_id=? GROUP BY 1 ORDER BY n DESC`, latest.rfp_id));
  console.log('\n=== events (last 10) ===');
  console.table(query(`SELECT substr(ts,12,8) t, agent, action, level, substr(detail,1,70) detail FROM events WHERE rfp_id=? ORDER BY id DESC LIMIT 10`, latest.rfp_id));
}
