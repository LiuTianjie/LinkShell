# Preserve JNI native methods and C->Kotlin callback targets under R8 minification.
-keep class expo.modules.linkscreen.NativeTransportAndroid {
  native <methods>;
  void onNativeStateChanged(int, int, boolean);
  void onNativeVideoFrame(int, int, int, long, int, int, int, int, int, int, byte[]);
  void onNativeCursorEvent(int, int, int, int);
  void onNativeAudioPacket(boolean, byte[]);
  void onNativeAudioChannelPacket(int, byte[]);
  void onNativeControlMessage(byte[]);
  void onNativeLocalCandidate(byte[]);
}
-keepclassmembers class expo.modules.linkscreen.LinkScreenView$AndroidScreenBridge {
  @android.webkit.JavascriptInterface <methods>;
}
