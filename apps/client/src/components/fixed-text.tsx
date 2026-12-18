import { forwardRef } from "react";
import { Platform, StyleSheet, Text as NativeText, TextInput as NativeTextInput, type TextProps, type TextInputProps } from "react-native";

// Keep typography at the app's chosen point sizes while the surrounding layout resizes.
export type Text = NativeText;
export const Text = forwardRef<NativeText, TextProps>(function Text(props, ref) {
  return (
    <NativeText
      {...props}
      ref={ref}
      allowFontScaling={false}
      maxFontSizeMultiplier={1}
      // Prevent Android's balanced highQuality breaker from splitting or clipping short CJK labels on OEM fonts.
      textBreakStrategy={props.textBreakStrategy ?? (Platform.OS === "android" ? "simple" : undefined)}
    />
  );
});

export type TextInput = NativeTextInput;
export const TextInput = forwardRef<NativeTextInput, TextInputProps>(function TextInput(props, ref) {
  const fieldStyle = StyleSheet.flatten(props.style);
  // Reset kerning left on recycled iOS fields, while preserving intentional spacing (pairing codes).
  // Single-line fields keep their native line height.
  const style = Platform.OS === "ios" && !props.multiline
    ? { ...fieldStyle, lineHeight: undefined, letterSpacing: fieldStyle?.letterSpacing ?? 0 }
    : fieldStyle;
  return <NativeTextInput {...props} style={style} ref={ref} allowFontScaling={false} maxFontSizeMultiplier={1} />;
});
