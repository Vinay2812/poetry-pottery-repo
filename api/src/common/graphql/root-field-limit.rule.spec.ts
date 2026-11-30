import { buildSchema, getIntrospectionQuery, parse, validate } from "graphql";
import { describe, expect, it } from "vitest";

import { rootFieldLimitRule } from "./root-field-limit.rule";

const schema = buildSchema(`
  type Product { id: Int! }
  type Query { products: [Product!]!, product(slug: String!): Product }
`);

function errorsFor(query: string, max: number): string[] {
  return validate(schema, parse(query), [rootFieldLimitRule(max)]).map(
    (error) => error.message,
  );
}

describe("rootFieldLimitRule", () => {
  it("accepts an operation at the limit", () => {
    expect(
      errorsFor('{ products { id } product(slug: "a") { id } }', 2),
    ).toEqual([]);
  });

  it("counts every alias of the same field", () => {
    const query = `{ a: products { id } b: products { id } c: products { id } }`;
    expect(errorsFor(query, 2)).toEqual([
      "Operation asks for 3 root fields; the limit is 2",
    ]);
  });

  it("counts root fields spread through named and inline fragments", () => {
    const query = `
      query { ...Q ... on Query { c: products { id } } }
      fragment Q on Query { a: products { id } b: products { id } }
    `;
    expect(errorsFor(query, 2)).toEqual([
      "Operation asks for 3 root fields; the limit is 2",
    ]);
  });

  it("leaves __typename and introspection alone", () => {
    expect(errorsFor("{ __typename products { id } }", 1)).toEqual([]);
    expect(errorsFor(getIntrospectionQuery(), 1)).toEqual([]);
  });

  it("counts a fragment spread twice as twice the fields", () => {
    const query = `
      query { ...Q ...Q }
      fragment Q on Query { a: products { id } b: products { id } }
    `;
    expect(errorsFor(query, 3)).toEqual([
      "Operation asks for 4 root fields; the limit is 3",
    ]);
  });

  it("walks a fragment spread many times only once", () => {
    // Each fragment spreads the next twice: unmemoised, this is 2^30 walks.
    const fragments = Array.from(
      { length: 30 },
      (_, i) => `fragment F${i} on Query { ...F${i + 1} ...F${i + 1} }`,
    ).join("\n");
    const query = `query { ...F0 }\n${fragments}\nfragment F30 on Query { __typename }`;
    const started = performance.now();
    expect(errorsFor(query, 2)).toEqual([]);
    expect(performance.now() - started).toBeLessThan(500);
  });
});
