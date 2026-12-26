import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { DuoOrientation, DuoPose } from "../../device/duoControl.ts";

export type DuoPhysicalOrientation = DuoOrientation | "faceup" | "facedown";

const nativeOrientations = {
  portrait: "portrait",
  pud: "portrait_upside_down",
  "landscape-left": "landscape_left",
  "landscape-right": "landscape_right",
  faceup: "faceup",
  facedown: "facedown",
} as const satisfies Record<string, DuoPhysicalOrientation>;

export const DUO_HINGE_ANGLE_TOLERANCE = 0.5;

const decodeObservedDuoState = Schema.decodeUnknownOption(
  Schema.Struct({
    hingeAngle: Schema.optionalKey(
      Schema.NullOr(Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 180 }))),
    ),
    physicalOrientation: Schema.optionalKey(
      Schema.NullOr(
        Schema.Literals([
          "portrait",
          "pud",
          "landscape-left",
          "landscape-right",
          "faceup",
          "facedown",
        ]),
      ),
    ),
    tableMode: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  }),
);

/** serve-sim broadcasts native observations alongside its process-local command state. */
export function observedDuoHingeState(value: unknown) {
  const decoded = decodeObservedDuoState(value);
  if (Option.isNone(decoded)) return null;
  const { hingeAngle, physicalOrientation: nativeOrientation, tableMode } = decoded.value;
  const physicalOrientation = nativeOrientation ? nativeOrientations[nativeOrientation] : null;
  let hingePose: DuoPose | null = null;
  if (hingeAngle != null) {
    // The hub recognizes presets with half a degree of native readback tolerance.
    if (
      Math.abs(hingeAngle - 80) <= DUO_HINGE_ANGLE_TOLERANCE &&
      physicalOrientation === "facedown" &&
      tableMode === true
    ) {
      hingePose = "tent";
    } else if (tableMode === false) {
      if (
        Math.abs(hingeAngle - 90) <= DUO_HINGE_ANGLE_TOLERANCE &&
        physicalOrientation === "landscape_left"
      ) {
        hingePose = "laptop";
      } else if (physicalOrientation === "portrait") {
        if (hingeAngle <= DUO_HINGE_ANGLE_TOLERANCE) hingePose = "closed";
        else if (hingeAngle >= 180 - DUO_HINGE_ANGLE_TOLERANCE) hingePose = "open";
        else if (Math.abs(hingeAngle - 90) <= DUO_HINGE_ANGLE_TOLERANCE) hingePose = "book";
      }
    }
  }
  return {
    ...(hingeAngle == null ? {} : { hingeAngle }),
    ...(physicalOrientation === null ? {} : { physicalOrientation }),
    ...(tableMode == null ? {} : { tableMode }),
    ...(hingeAngle == null || physicalOrientation === null
      ? {}
      : {
          tableModeAvailable:
            hingeAngle === 0
              ? physicalOrientation === "landscape_left" ||
                physicalOrientation === "landscape_right"
              : hingeAngle === 180
                ? physicalOrientation === "portrait"
                : physicalOrientation !== "faceup",
        }),
    hingePose,
  };
}

export function duoPhysicalRotation(orientation: DuoPhysicalOrientation | undefined) {
  // Native device orientation names the direction opposite the interface rotation.
  if (orientation === "landscape_left") return "landscape_right";
  if (orientation === "landscape_right") return "landscape_left";
  return orientation === "faceup" || orientation === "facedown" ? undefined : orientation;
}
