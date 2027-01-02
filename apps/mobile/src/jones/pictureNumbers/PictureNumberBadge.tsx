import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { pictureNumberOf } from "@t3tools/shared/jones/pictureNumbers";
import { useGT } from "gt-react-native";
import type { ReactNode } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { useEnvironmentServerConfig } from "../../state/entities";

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
  const gt = useGT();
  const number = pictureNumberOf(props.picture);
  if (number === undefined) return null;
  const { diameter, fontSize, ...size } = SIZES[props.size ?? "default"];
  const offset = props.offset ?? size.offset;
  return (
    <View
      accessible
      accessibilityLabel={gt`Picture ${{ number }}`}
      pointerEvents="none"
      // A light ring around a dark disc stays readable on any picture.
      className="absolute items-center justify-center border border-white/80 bg-black/80"
      style={{
        right: offset,
        bottom: offset,
        height: diameter,
        minWidth: diameter,
        borderRadius: diameter / 2,
        paddingHorizontal: 2,
      }}
    >
      <Text
        allowFontScaling={false}
        className="font-t3-bold tabular-nums text-white"
        style={{ fontSize, lineHeight: fontSize + 2 }}
      >
        {number}
      </Text>
    </View>
  );
}

/** A draft picture's number. An older server drops the numbers, so none show for it. */
export function DraftPictureNumberBadge(props: {
  readonly environmentId: EnvironmentId | undefined;
  readonly picture: object;
  readonly compact?: boolean | undefined;
}) {
  const config = useEnvironmentServerConfig(props.environmentId ?? null);
  if (config && config.environment.capabilities.pictureNumbers !== true) return null;
  return <PictureNumberBadge picture={props.picture} size={props.compact ? "small" : "default"} />;
}

/** A picture as large as its content, with its number over its corner. */
export function NumberedPicture(props: {
  readonly picture: object;
  readonly className?: string;
  readonly children: ReactNode;
}) {
  return (
    <View className={props.className}>
      {props.children}
      <PictureNumberBadge picture={props.picture} offset={8} />
    </View>
  );
}
