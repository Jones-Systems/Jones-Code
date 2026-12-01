import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import { knownOr } from "./tolerantDecode.ts";

const Color = Schema.Literals(["red", "green"]);

describe("knownOr", () => {
  it("decodes known values and replaces anything else with the fallback", () => {
    const decode = Schema.decodeUnknownSync(knownOr(Color, "green"));
    expect(decode("red")).toBe("red");
    for (const value of ["blue", 1, null, undefined, { color: "red" }]) {
      expect(decode(value)).toBe("green");
    }
  });

  it("encodes a fallback that the known schema accepts", () => {
    const encode = Schema.encodeUnknownSync(knownOr(Color, "green"));
    expect(encode("green")).toBe("green");
  });

  it("never encodes a decode-only fallback or an unknown value", () => {
    const schema = knownOr(Color, "unknown");
    expect(Schema.decodeSync(schema)("blue")).toBe("unknown");
    expect(() => Schema.encodeUnknownSync(schema)("unknown")).toThrow();
    expect(() => Schema.encodeUnknownSync(schema)("blue")).toThrow();
    expect(Schema.encodeUnknownSync(schema)("red")).toBe("red");
  });

  it("returns a fresh fallback on every decode", () => {
    const Point = Schema.Struct({ x: Schema.Number });
    const decode = Schema.decodeUnknownSync(knownOr(Point, { x: 0 }));
    const first = decode("unreadable") as { x: number };
    const second = decode(null);
    expect(first).toEqual({ x: 0 });
    expect(second).toEqual({ x: 0 });
    expect(first).not.toBe(second);
    first.x = 9;
    expect(decode("unreadable")).toEqual({ x: 0 });
  });

  it("applies the known schema's own decoding inside a struct", () => {
    const shape = Schema.Struct({
      size: knownOr(Schema.NumberFromString.check(Schema.isInt()), -1),
    });
    expect(Schema.decodeSync(shape)({ size: "4" })).toEqual({ size: 4 });
    expect(Schema.decodeSync(shape)({ size: "four" })).toEqual({ size: -1 });
    expect(Schema.encodeUnknownSync(shape)({ size: 4 })).toEqual({ size: "4" });
  });
});
