// k6 run -e BASE_URL=http://localhost:3000 -e API_KEY=dbk_... apps/api/load/k6.js   (after load/seed.sql, on a scratch database)
// Raise RATE_LIMIT_PER_MINUTE and BRIEF_RATE_LIMIT_PER_MINUTE first: every request comes from one address and one key.
// A sales team reading its deal list and opening deals, while call recorders post notes.
import http from "k6/http";
import { check, sleep } from "k6";

const BASE = __ENV.BASE_URL || "http://localhost:3000";
const AUTH = { headers: { authorization: `Bearer ${__ENV.API_KEY}`, "content-type": "application/json" } };
const tagged = (name) => ({ ...AUTH, tags: { name } });

export const options = {
  scenarios: {
    team: {
      executor: "ramping-vus",
      exec: "team",
      stages: [
        { duration: "10s", target: 50 },
        { duration: "30s", target: 50 },
        { duration: "5s", target: 0 },
      ],
    },
    recorders: { executor: "constant-arrival-rate", exec: "recorder", rate: 10, timeUnit: "1s", duration: "40s", preAllocatedVUs: 10 },
  },
  thresholds: {
    http_req_failed: ["rate<0.01"],
    "http_req_duration{name:list}": ["p(95)<300"],
    "http_req_duration{name:deal}": ["p(95)<300"],
    "http_req_duration{name:note}": ["p(95)<200"],
    checks: ["rate>0.99"],
  },
};

const page = () => http.get(`${BASE}/v1/deals?limit=20&offset=${Math.floor(Math.random() * 200) * 20}`, tagged("list"));

export function setup() {
  return { ids: Array.from({ length: 10 }, () => page().json("deals.#.id")).flat() };
}
const pick = (ids) => ids[Math.floor(Math.random() * ids.length)];

export function team({ ids }) {
  check(page(), { "list 200": (r) => r.status === 200 && r.json("deals.#") === 20 });
  for (let i = 0; i < 3; i++) check(http.get(`${BASE}/v1/deals/${pick(ids)}`, tagged("deal")), { "deal 200": (r) => r.status === 200 });
  sleep(0.5);
}

export function recorder({ ids }) {
  const body = JSON.stringify({ title: "Call", body: "Next step: send the revised price by Friday\n".repeat(50) });
  check(http.post(`${BASE}/v1/deals/${pick(ids)}/notes`, body, tagged("note")), { "note 201": (r) => r.status === 201 });
}
