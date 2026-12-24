import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";

import { environmentDropIndex, moveEnvironment } from "./environmentOrder";

const first = EnvironmentId.make("first");
const second = EnvironmentId.make("second");
const third = EnvironmentId.make("third");
const order = [first, second, third];
const heights = new Map([
  [first, 60],
  [second, 80],
  [third, 100],
]);

it("drops across the midpoints of measured neighbors in either direction", () => {
  expect(environmentDropIndex(order, heights, 0, 39)).toBe(0);
  expect(environmentDropIndex(order, heights, 0, 40)).toBe(1);
  expect(environmentDropIndex(order, heights, 0, 129)).toBe(1);
  expect(environmentDropIndex(order, heights, 0, 130)).toBe(2);
  expect(environmentDropIndex(order, heights, 2, -110)).toBe(0);
  expect(environmentDropIndex(order, new Map(), 2, -200)).toBe(2);
});

it("moves a row without mutating the saved order and ignores invalid moves", () => {
  expect(moveEnvironment(order, 1, 0)).toEqual([second, first, third]);
  expect(moveEnvironment(order, 0, 2)).toEqual([second, third, first]);
  expect(order).toEqual([first, second, third]);
  expect(moveEnvironment(order, 0, -1)).toBe(order);
  expect(moveEnvironment(order, 2, 3)).toBe(order);
});
