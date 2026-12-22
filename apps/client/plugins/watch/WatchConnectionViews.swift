import SwiftUI

struct WatchConnectionView: View {
  @ObservedObject var store: WatchSessionStore
  @State private var confirmLogout = false

  var body: some View {
    List {
      Section(watchText(zh: "连接方式", en: "Connection", ja: "接続方法")) {
        Toggle(watchText(zh: "腕表独立连接", en: "Connect on its own", ja: "Watch 単独で接続"), isOn: Binding(get: { store.independent }, set: { store.setIndependent($0) }))
          .disabled(store.pendingCommandId != nil)
        Text(store.independent ? watchText(zh: "通过 Wi-Fi 或蜂窝网络连接电脑，打开腕表 App 时同步。", en: "Connects to your computer over Wi-Fi or cellular and syncs while the app is open.", ja: "Wi-Fi またはモバイル通信でコンピュータに接続し、アプリを開いている間に同期します。") : watchText(zh: "通过已配对的 iPhone 同步，请在手机上打开 LinkShell。", en: "Syncs through your paired iPhone. Open LinkShell on the phone.", ja: "ペアリングした iPhone 経由で同期します。iPhone で LinkShell を開いてください。"))
          .font(.caption).foregroundStyle(.secondary)
      }
      if store.independent {
        Section(watchText(zh: "连接状态", en: "Status", ja: "接続状態")) {
          Text(store.direct.status).font(.caption)
          Button(watchText(zh: "重新连接", en: "Reconnect", ja: "再接続")) { store.direct.reconnect() }
        }
        Section(watchText(zh: "账号与配对", en: "Account & Pairing", ja: "アカウントとペアリング")) {
          if store.direct.signedIn {
            Text(store.direct.email ?? watchText(zh: "已登录", en: "Signed in", ja: "ログイン済み")).font(.caption)
            if let account = store.direct.account {
              NavigationLink(watchText(zh: "iTool 会员", en: "iTool Membership", ja: "iTool メンバーシップ")) { WatchMembershipView(account: account) }
            }
            Button(watchText(zh: "退出账号", en: "Sign Out", ja: "ログアウト"), role: .destructive) { confirmLogout = true }
          } else {
            NavigationLink(watchText(zh: "登录账号", en: "Sign In", ja: "ログイン")) { WatchLoginView(client: store.direct) }
          }
          NavigationLink(watchText(zh: "配对电脑", en: "Pair Computer", ja: "コンピュータをペアリング")) { WatchPairView(client: store.direct) }
        }
      }
    }
    .navigationTitle(watchText(zh: "连接设置", en: "Connection", ja: "接続設定"))
    .confirmationDialog(watchText(zh: "退出腕表上的账号？", en: "Sign out on this Watch?", ja: "この Watch でログアウトしますか？"), isPresented: $confirmLogout) {
      Button(watchText(zh: "退出账号", en: "Sign Out", ja: "ログアウト"), role: .destructive) {
        do { try store.direct.signOut() }
        catch { store.showNotice(ok: false, text: error.localizedDescription) }
      }
    }
  }
}

struct WatchMembershipView: View {
  @ObservedObject var account: WatchAccount

  var body: some View {
    List {
      if account.session != nil {
        Section(watchText(zh: "账户权益", en: "Membership", ja: "メンバーシップ")) {
          switch account.membership {
          case .unknown:
            Text(account.membershipLoading ? watchText(zh: "正在查询…", en: "Checking…", ja: "確認中…") : watchText(zh: "账户状态未确认", en: "Status unknown", ja: "状態を確認できません")).font(.caption)
          case .free:
            Label(watchText(zh: "基础账户", en: "Basic account", ja: "ベーシックアカウント"), systemImage: "person.crop.circle")
          case .pro(let expiry, let yearly):
            Label(yearly ? watchText(zh: "iTool 年度会员", en: "iTool Yearly", ja: "iTool 年間メンバー") : watchText(zh: "iTool 月度会员", en: "iTool Monthly", ja: "iTool 月間メンバー"), systemImage: "checkmark.seal.fill")
            Text(watchText(zh: "有效期至 \(expiry.formatted(date: .abbreviated, time: .omitted))", en: "Valid until \(expiry.formatted(date: .abbreviated, time: .omitted))", ja: "有効期限 \(expiry.formatted(date: .abbreviated, time: .omitted))"))
              .font(.caption).foregroundStyle(.secondary)
          }
          Button(account.membershipLoading ? watchText(zh: "正在刷新…", en: "Refreshing…", ja: "更新中…") : watchText(zh: "刷新账户状态", en: "Refresh Status", ja: "状態を更新")) {
            Task { await account.refreshMembership() }
          }.disabled(account.membershipLoading)
        }
        if account.membership == .free {
          // Text only: the watch sells nothing and never links to any purchase page (App Store 3.1.1).
          Text(watchText(zh: "可在电脑端 LinkShell 管理账户状态", en: "Manage your account in LinkShell on your computer", ja: "アカウントはコンピュータの LinkShell で管理できます"))
            .font(.caption2).foregroundStyle(.secondary)
        }
        if let error = account.membershipError {
          Text(error).font(.caption).foregroundStyle(WatchPalette.danger)
        }
      } else {
        Text(watchText(zh: "请先登录账号", en: "Sign in first", ja: "先にログインしてください")).font(.caption).foregroundStyle(.secondary)
      }
    }
    .navigationTitle(watchText(zh: "iTool 会员", en: "iTool Membership", ja: "iTool メンバーシップ"))
    .task(id: account.session?.userID) {
      await account.refreshMembership()
    }
  }
}

struct WatchLoginView: View {
  @ObservedObject var client: WatchDirectClient
  @Environment(\.dismiss) private var dismiss
  @State private var email = ""
  @State private var password = ""
  @State private var errorText: String?

  var body: some View {
    List {
      Text(watchText(zh: "使用 iTool 账号登录，同账号的电脑会自动显示。", en: "Sign in with your iTool account. Computers on the same account show up on their own.", ja: "iTool アカウントでログインすると、同じアカウントのコンピュータが自動で表示されます。"))
        .font(.caption).foregroundStyle(.secondary)
      TextField(watchText(zh: "邮箱", en: "Email", ja: "メールアドレス"), text: $email).textContentType(.emailAddress)
        .textInputAutocapitalization(.never).autocorrectionDisabled()
      SecureField(watchText(zh: "密码", en: "Password", ja: "パスワード"), text: $password).textContentType(.password)
      if let errorText { Text(errorText).font(.caption).foregroundStyle(WatchPalette.danger) }
      Button(client.working ? watchText(zh: "正在登录…", en: "Signing in…", ja: "ログイン中…") : watchText(zh: "登录", en: "Sign In", ja: "ログイン")) {
        Task {
          do {
            try await client.signIn(email: email.trimmingCharacters(in: .whitespacesAndNewlines), password: password)
            password = ""; dismiss()
          } catch { errorText = error.localizedDescription }
        }
      }.disabled(client.working || email.isEmpty || password.isEmpty)
      Text(watchText(zh: "使用第三方登录的账号也可以选择配对电脑，无需输入密码。", en: "Use a third-party sign-in? Pair a computer instead, no password needed.", ja: "外部サービスでログインしたアカウントは、パスワードなしでコンピュータをペアリングできます。"))
        .font(.caption).foregroundStyle(.secondary)
    }.navigationTitle(watchText(zh: "登录账号", en: "Sign In", ja: "ログイン"))
  }
}

struct WatchPairView: View {
  @ObservedObject var client: WatchDirectClient
  @Environment(\.dismiss) private var dismiss
  @State private var code = ""
  @State private var errorText: String?
  @State private var gateway = ""

  var body: some View {
    List {
      Text(watchText(zh: "在电脑运行 linkshell pair，将六位配对码填入下方。", en: "Run linkshell pair on your computer and enter the 6-digit code below.", ja: "コンピュータで linkshell pair を実行し、6 桁のコードを下に入力してください。"))
        .font(.caption).foregroundStyle(.secondary)
      TextField(watchText(zh: "六位配对码", en: "6-digit code", ja: "6 桁のコード"), text: $code).textContentType(.oneTimeCode)
      Text(client.status).font(.caption).foregroundStyle(.secondary)
      if let errorText { Text(errorText).font(.caption).foregroundStyle(WatchPalette.danger) }
      Button(client.working ? watchText(zh: "正在配对…", en: "Pairing…", ja: "ペアリング中…") : watchText(zh: "配对电脑", en: "Pair Computer", ja: "コンピュータをペアリング")) {
        Task {
          do { try await client.pair(code: code); dismiss() }
          catch { errorText = error.localizedDescription }
        }
      }.disabled(client.working || !client.gatewayReady || code.filter(\.isNumber).count != 6)
      Section(watchText(zh: "网关", en: "Gateway", ja: "ゲートウェイ")) {
        TextField(watchText(zh: "HTTPS 网关地址", en: "HTTPS gateway address", ja: "HTTPS ゲートウェイのアドレス"), text: $gateway)
          .textInputAutocapitalization(.never).autocorrectionDisabled()
        Button(watchText(zh: "连接此网关", en: "Use This Gateway", ja: "このゲートウェイに接続")) { client.gatewayText = gateway; client.reconnect() }
        Text(watchText(zh: "电脑和腕表需要使用同一网关。自建网关需要支持腕表连接。", en: "The computer and Watch must use the same gateway. A self-hosted one must support Watch connections.", ja: "コンピュータと Watch は同じゲートウェイを使う必要があります。自前のゲートウェイは Watch 接続に対応している必要があります。"))
          .font(.caption).foregroundStyle(.secondary)
      }
    }.navigationTitle(watchText(zh: "配对电脑", en: "Pair Computer", ja: "コンピュータをペアリング"))
      .onAppear { gateway = client.gatewayText }
  }
}
