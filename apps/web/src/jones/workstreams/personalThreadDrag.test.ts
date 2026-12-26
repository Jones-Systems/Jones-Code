import { describe, expect, it } from "vite-plus/test";
import { resolvePersonalThreadDragSlot } from "./personalThreadDrag";

const row = (key: string, height = 100, positionable = true) => ({ key, height, positionable });
const before = (neighborKey: string) => ({ neighborKey, after: false });
const after = (neighborKey: string) => ({ neighborKey, after: true });

describe("personal thread drag slots", () => {
  it.each([0.2, 0.5, 0.8])("uses the same swap threshold at grab fraction %s", (grab) => {
    const listContentTop = 200;
    const sourceHeight = 100;
    const rows = [row("neighbor")];
    for (const overlap of [0.49, 0.5, 0.51, 0.7]) {
      const travel = sourceHeight * overlap;
      const grabOffset = sourceHeight * grab;
      const upwardPointer = listContentTop + sourceHeight + grabOffset - travel;
      const downwardPointer = listContentTop + grabOffset + travel;
      const options = { listContentTop, rows, rowGap: 0, sameGroup: true };
      expect(
        resolvePersonalThreadDragSlot({
          ...options,
          ghostTop: upwardPointer - grabOffset,
          sourceIndex: 1,
        }),
      ).toEqual(overlap >= 0.5 ? before("neighbor") : null);
      expect(
        resolvePersonalThreadDragSlot({
          ...options,
          ghostTop: downwardPointer - grabOffset,
          sourceIndex: 0,
        }),
      ).toEqual(overlap > 0.5 ? after("neighbor") : null);
    }
  });

  it.each([
    { sourceHeight: 120, neighborHeight: 40 },
    { sourceHeight: 40, neighborHeight: 120 },
  ])(
    "crosses the target midpoint with the leading edge ($sourceHeight over $neighborHeight)",
    ({ sourceHeight, neighborHeight }) => {
      const listContentTop = 200;
      const rowGap = 3;
      const options = {
        listContentTop,
        rows: [row("neighbor", neighborHeight)],
        rowGap,
        sameGroup: true,
      };
      const upwardMidpoint = listContentTop + neighborHeight / 2;
      const downwardMidpoint = listContentTop + sourceHeight + rowGap + neighborHeight / 2;
      expect(
        resolvePersonalThreadDragSlot({ ...options, ghostTop: upwardMidpoint + 1, sourceIndex: 1 }),
      ).toBeNull();
      expect(
        resolvePersonalThreadDragSlot({ ...options, ghostTop: upwardMidpoint - 1, sourceIndex: 1 }),
      ).toEqual(before("neighbor"));
      expect(
        resolvePersonalThreadDragSlot({
          ...options,
          ghostTop: downwardMidpoint - sourceHeight - rowGap - 1,
          sourceIndex: 0,
        }),
      ).toBeNull();
      expect(
        resolvePersonalThreadDragSlot({
          ...options,
          ghostTop: downwardMidpoint - sourceHeight - rowGap + 1,
          sourceIndex: 0,
        }),
      ).toEqual(after("neighbor"));
    },
  );

  it("keeps the same thresholds when the first visible element is the insertion gap", () => {
    const options = {
      listContentTop: 200,
      rows: [row("first"), row("second")],
      rowGap: 0,
      sameGroup: true,
      sourceIndex: 2,
    };
    expect(resolvePersonalThreadDragSlot({ ...options, ghostTop: 249 })).toEqual(before("first"));
    expect(resolvePersonalThreadDragSlot({ ...options, ghostTop: 248 })).toEqual(before("first"));
    expect(resolvePersonalThreadDragSlot({ ...options, ghostTop: 251 })).toEqual(before("second"));
  });

  it("traverses several rows in either direction, including the end of the list", () => {
    const options = {
      listContentTop: 0,
      rows: [row("first", 40), row("second", 60), row("third", 80)],
      rowGap: 4,
      sameGroup: true,
    };
    expect(
      [75, 21, 20].map((ghostTop) =>
        resolvePersonalThreadDragSlot({ ...options, ghostTop, sourceIndex: 3 }),
      ),
    ).toEqual([before("third"), before("second"), before("first")]);
    expect(
      [21, 75, 149].map((ghostTop) =>
        resolvePersonalThreadDragSlot({ ...options, ghostTop, sourceIndex: 0 }),
      ),
    ).toEqual([after("first"), after("second"), after("third")]);
  });

  it("uses an eligible neighbor at the pinned boundary and rejects the pinned-only slots for active cards", () => {
    const options = {
      listContentTop: 0,
      rows: [row("pin-a", 100, false), row("pin-b", 100, false), row("active")],
      rowGap: 0,
      sameGroup: true,
      sourceIndex: 3,
    };
    expect(resolvePersonalThreadDragSlot({ ...options, ghostTop: 99 })).toBeNull();
    expect(resolvePersonalThreadDragSlot({ ...options, ghostTop: 200 })).toEqual(before("active"));
  });

  it.each([true, false])(
    "gives an unpinned card the slot ahead of each pin and none below the last (sameGroup=%s)",
    (sameGroup) => {
      const pin = (key: string) => ({ ...row(key), beforeOnly: true });
      const options = { listContentTop: 0, rowGap: 0, sameGroup };
      const pins = [pin("pin-a"), pin("pin-b")];
      const withActive = {
        ...options,
        rows: [...pins, row("active")],
        sourceIndex: sameGroup ? 3 : -1,
      };
      const slot = (ghostTop: number) => resolvePersonalThreadDragSlot({ ...withActive, ghostTop });
      expect(slot(-20)).toEqual(before("pin-a"));
      expect(slot(100)).toEqual(before("pin-b"));
      expect(slot(200)).toEqual(before("active"));
      expect(
        resolvePersonalThreadDragSlot({
          ...options,
          rows: pins,
          sourceIndex: sameGroup ? 2 : -1,
          ghostTop: 200,
        }),
      ).toBeNull();
    },
  );

  it("allows the last pin to unpin in place when targeting the first active card", () => {
    const options = {
      ghostTop: 110,
      listContentTop: 0,
      rows: [row("pin"), row("active")],
      rowGap: 0,
      sameGroup: true,
      sourceIndex: 1,
    };
    expect(resolvePersonalThreadDragSlot(options)).toBeNull();
    expect(resolvePersonalThreadDragSlot({ ...options, sameSlotBeforeKey: "active" })).toEqual(
      before("active"),
    );
    expect(resolvePersonalThreadDragSlot({ ...options, sameSlotBeforeKey: "pin" })).toBeNull();
  });

  it("encodes cross-group entry from above and below and falls back to the next eligible row", () => {
    const options = {
      listContentTop: 200,
      rows: [row("first"), row("last")],
      rowGap: 0,
      sameGroup: false,
      sourceIndex: -1,
    };
    expect(resolvePersonalThreadDragSlot({ ...options, ghostTop: 190 })).toEqual(before("first"));
    expect(resolvePersonalThreadDragSlot({ ...options, ghostTop: 270 })).toEqual(after("first"));
    expect(resolvePersonalThreadDragSlot({ ...options, ghostTop: 370 })).toEqual(after("last"));
    expect(
      resolvePersonalThreadDragSlot({
        ...options,
        ghostTop: 270,
        rows: [row("pin", 100, false), row("last")],
      }),
    ).toEqual(before("last"));
  });
});
