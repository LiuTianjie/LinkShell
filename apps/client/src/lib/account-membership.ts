import { fetchProMembership } from "@linkshell/client-core";
import accountConfig from "../../config/account.json";
import { useAccount } from "./account";
import { localText } from "./locale-text";

async function tokenFor(userId: string): Promise<string> {
  if (useAccount.getState().session?.userId !== userId) throw new Error(localText({ zh: "账号已切换，请重新打开账户页", en: "The account changed. Reopen the account page.", ja: "アカウントが切り替わりました。アカウント画面を開き直してください" }));
  const accessToken = await useAccount.getState().token();
  // Token refresh may finish after the user signs out or switches accounts.
  if (useAccount.getState().session?.userId !== userId) throw new Error(localText({ zh: "账号已切换，请重新打开账户页", en: "The account changed. Reopen the account page.", ja: "アカウントが切り替わりました。アカウント画面を開き直してください" }));
  if (!accessToken) throw new Error(localText({ zh: "登录已失效，请重新登录", en: "Your sign-in expired. Sign in again.", ja: "ログインの有効期限が切れました。もう一度サインインしてください" }));
  return accessToken;
}

export async function loadAccountMembership(userId: string) {
  return fetchProMembership({
    accountUrl: accountConfig.url,
    anonKey: accountConfig.anonKey,
    accessToken: await tokenFor(userId),
    userId,
  });
}
