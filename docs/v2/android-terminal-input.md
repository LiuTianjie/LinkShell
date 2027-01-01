# Android 终端字体与语音输入

Android 原生终端随模块打包 JetBrains Mono NL 2.304 的常规、粗体、斜体和粗斜体，避免手机系统替换 `monospace` 后出现不同字形和合成粗体。四种字重保持相同的字符宽度；中文和 emoji 使用 Android 字体回退，Nerd Font 符号继续走原有符号字体。字号设置和缩放范围不变。字体来源与 SIL Open Font License 见 `apps/client/modules/link-terminal/THIRD_PARTY_NOTICES.txt`。

终端的 Android 输入连接使用普通文本编辑器，不再声明可见密码类型。输入法因此可以自行提供语音入口；仍关闭自动建议以免修改命令。中文和语音的中间组合文字留在本地，确认后只向终端提交一次；已提交文字的退格仍发送终端按键。

应用内麦克风按钮使用 [手机本地听写](mobile-dictation.md)。录音通过 Android AudioRecord 直接进入本机 TinyASR，不依赖系统识别服务。实时文字只更新草稿，点击「完成」后可继续编辑。「插入终端」走既有粘贴流程，不额外附加回车。单行语音可点击发送，等最终结果返回后提交。遇到多行结果会保留草稿，插入前需确认。终端只用热词辅助识别，不做会话输入框的自动文本替换。

## 验证范围

Android instrumentation 覆盖普通文本输入类型、组合文字只提交一次、四种字体等宽。字体文件检查确认四种字重的 ASCII 字符宽度均为 600/1000 em。

原生 Kotlin、JNI、模型或字体资源变化均需要重建 Android 应用。终端输入法组合文字、真实设备音频路由和厂商权限提示需要在设备上验收。
