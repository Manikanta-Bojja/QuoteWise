/**
 * Specification: a ply must be written as "<n> ply", a size as "L x W x H", and neither may come
 * from a conditional offer ("agar 5 ply chahiye toh 24" describes the 5-ply option, not the
 * main rate).
 */
import { type FactRule, unknownBecause } from "../types";

const PLY = /(\d+)\s*-?\s*ply/g;
const DIMENSIONS = /\d+(?:\.\d+)?\s*[x×*]\s*\d+(?:\.\d+)?\s*[x×*]\s*\d+(?:\.\d+)?/;

export const spec: FactRule = {
  id: "spec",
  appliesTo: (path) => path === "spec.ply" || path === "spec.dimensions",
  check({ path, fact, source, where }) {
    if (path === "spec.ply") {
      const plies = [...source.matchAll(PLY)].map((m) => Number(m[1]));
      if (!plies.includes(fact.value as number)) {
        return {
          fact: unknownBecause("Ply not written as '<n> ply' in the cited words"),
          issues: [{ code: "NOT_A_SPEC", path, message: `"${fact.source}" does not state ${String(fact.value)}-ply`, discarded: fact }],
        };
      }
    }
    if (path === "spec.dimensions" && !DIMENSIONS.test(source)) {
      return {
        fact: unknownBecause("Size not written as L x W x H in the cited words"),
        issues: [{ code: "NOT_A_SPEC", path, message: `"${fact.source}" is not a box size`, discarded: fact }],
      };
    }
    const conditional = where?.clauses.find((c) => c.conditional);
    if (conditional) {
      return {
        fact: unknownBecause(`Stated only for a conditional offer: "${conditional.text}"`),
        issues: [
          {
            code: "FROM_CONDITIONAL_OFFER",
            path,
            message: `Taken from a conditional offer ("${conditional.text}"), not the main quote`,
            discarded: fact,
          },
        ],
      };
    }
    return {};
  },
};
