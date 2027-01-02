import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { pictureNumberOf } from "@t3tools/shared/jones/pictureNumbers";
import { Text, View } from "nitro-ui-renderer";

import { environmentServerConfigsAtom } from "../../state/threadList.ts";

// The small badge hangs over the corner of thumbnails too small to hold it.
const SIZES = {
  default: { diameter: 18, offset: 4, fontSize: 11 },
  small: { diameter: 13, offset: -3, fontSize: 9 },
} as const;

/** The picture's number, over its bottom right corner. Taps go through to the picture. */
export function PictureNumberBadge(props: {
  readonly picture: object;
  readonly size?: keyof typeof SIZES;
  /** Distance from the corner, for pictures whose rounding would cut the badge. */
  readonly offset?: number;
}) {
  const number = pictureNumberOf(props.picture);
  if (number === undefined) return null;
  const { diameter, fontSize, ...size } = SIZES[props.size ?? "default"];
  const offset = props.offset ?? size.offset;
  return (
    <View
      isUserInteractionEnabled={false}
      layout={{
        position: "absolute",
        right: offset,
        bottom: offset,
        height: diameter,
        minWidth: diameter,
        paddingLeft: 2,
        paddingRight: 2,
        borderWidth: 1,
        alignItems: "center",
        justifyContent: "center",
      }}
      // A light ring around a dark disc stays readable on any picture.
      style={{
        background: "rgba(0, 0, 0, 0.8)",
        borderColor: "rgba(255, 255, 255, 0.8)",
        cornerRadius: diameter / 2,
      }}
    >
      <Text fontSize={fontSize} fontWeight="bold" color="#ffffff">
        {String(number)}
      </Text>
    </View>
  );
}

/** A draft picture's number. An older server drops the numbers, so none show for it. */
export function DraftPictureNumberBadge(props: {
  readonly environmentId: EnvironmentId;
  readonly picture: object;
  readonly size?: keyof typeof SIZES;
}) {
  const config = useAtomValue(environmentServerConfigsAtom).get(props.environmentId);
  if (config && config.environment.capabilities.pictureNumbers !== true) return null;
  return <PictureNumberBadge picture={props.picture} size={props.size ?? "default"} />;
}
