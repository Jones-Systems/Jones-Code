import { assert, it } from "@effect/vitest";
import { makeWriterPacing, writerCoverage } from "./writerPacing.ts";

const settled = async (pending: Promise<void>) => {
  let done = false;
  void pending.then(() => {
    done = true;
  });
  await Promise.resolve();
  await Promise.resolve();
  return done;
};

it("admits transaction i only after i compute requests per lane", async () => {
  const pacing = makeWriterPacing(3);
  assert.isTrue(await settled(pacing.until(0)));
  const second = pacing.until(2);
  for (let request = 0; request < 5; request++) pacing.advance();
  assert.isFalse(await settled(second));
  pacing.advance();
  assert.isTrue(await settled(second));
  assert.equal(pacing.progress(), 6);
});

it("releases every waiter when compute settles early, including after failure", async () => {
  const pacing = makeWriterPacing(2);
  const late = [pacing.until(400), pacing.until(499)];
  pacing.advance();
  assert.isFalse(await settled(late[0]!));
  pacing.finish();
  assert.isTrue(await settled(late[0]!));
  assert.isTrue(await settled(late[1]!));
  assert.isTrue(await settled(pacing.until(10_000)));
});

it("rejects a lane count that cannot pace", () => {
  assert.throws(() => makeWriterPacing(0));
  assert.throws(() => makeWriterPacing(1.5));
});

it("reports writer coverage of the compute span and keeps absence explicit", () => {
  assert.deepEqual(writerCoverage({ start: 10, end: 110 }, { start: 12, end: 102 }), {
    computeMs: 100,
    writerSpanMs: 90,
    coverage: 0.9,
  });
  assert.isNull(writerCoverage(undefined, { start: 0, end: 1 }));
  assert.isNull(writerCoverage({ start: 5, end: 5 }, { start: 5, end: 5 })?.coverage);
});
