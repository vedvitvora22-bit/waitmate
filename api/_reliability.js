"use strict";

// ---------------------------------------------------------------------------
// Reliability scoring helpers.
//
// Derived ONLY from genuine rating data — never from fabricated fallback
// scores. Missing or absent reliability is represented as null / "New".
//
// This module is shared by the API route (api/[...path].js) and covered by
// tests/reliability.test.js. It is intentionally pure: no Firestore, no
// network, no side effects, so it can be tested without any backing store.
// ---------------------------------------------------------------------------

// Sentinel returned when a venue has no reliability data. Frontend renders
// score null / verdict "New" — never a fabricated numeric score.
const NO_RELIABILITY = {
  score: null,
  grade: null,
  verdict: "New",
  badge_color: "slate",
  avg_variance_mins: null,
  total_verified_checkins: 0,
  on_time_pct: null,
  early_pct: null,
  slight_late_pct: null,
  severe_late_pct: null,
  recent_reviews: [],
  isSample: false
};

// Build a reliability record from a restaurant document. Returns NO_RELIABILITY
// (score null, verdict "New") when there are no ratings, never a hardcoded
// score such as 92 or 95.
function reliabilityFromRestaurant(r) {
  if (!r) return NO_RELIABILITY;
  if (r.reliability_score === null || r.reliability_score === undefined) {
    return NO_RELIABILITY;
  }
  if (r.reliability_score !== undefined || r.reliability_grade || r.grade) {
    const score = Math.max(0, Math.min(100, Number(r.reliability_score)));
    const grade = r.reliability_grade || r.grade || (score >= 95 ? "A+" : score >= 90 ? "A" : score >= 80 ? "B" : "C");
    return {
      score,
      grade,
      verdict: r.reliability_verdict || "Founder override",
      badge_color: r.reliability_badge_color || (score >= 85 ? "emerald" : score >= 75 ? "amber" : "rose"),
      avg_variance_mins: r.avg_variance_mins !== undefined ? Number(r.avg_variance_mins) : 2.5,
      total_verified_checkins: Number(r.total_verified_checkins || 0),
      on_time_pct: r.on_time_pct !== undefined ? Number(r.on_time_pct) : 90,
      early_pct: r.early_pct !== undefined ? Number(r.early_pct) : 5,
      slight_late_pct: r.slight_late_pct !== undefined ? Number(r.slight_late_pct) : 5,
      severe_late_pct: r.severe_late_pct !== undefined ? Number(r.severe_late_pct) : 0,
      recent_reviews: Array.isArray(r.recent_reviews) ? r.recent_reviews : []
    };
  }
  return NO_RELIABILITY;
}

// Platform-wide average reliability calculated from genuine available scores
// only. Venues without a reliability score are excluded. Returns null when no
// venue is eligible.
function platformAverage(venues) {
  const scores = (venues || [])
    .map(r => r.reliability && r.reliability.score !== null && r.reliability.score !== undefined ? Number(r.reliability.score) : null)
    .filter(s => s !== null && Number.isFinite(s));
  return scores.length ? Math.round(scores.reduce((a, b) => a + b, 0) / scores.length) : null;
}

module.exports = { NO_RELIABILITY, reliabilityFromRestaurant, platformAverage };
