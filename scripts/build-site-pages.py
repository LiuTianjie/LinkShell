#!/usr/bin/env python3
"""Writes the site's pages, its sitemap and its 404 page from docs/site/index.src.html.

The source is one multilingual document with five views (home, docs, pricing, and the
claude-code and codex landing pages). Every view in each of its languages gets its own address,
so each page a search engine sees has one language, one view, one <h1>, and its own title,
description, canonical URL, hreflang alternates, social cards and structured data:

    /      /docs/      /pricing/      /claude-code/      /codex/      (Chinese; the root is x-default)
    /en/   /en/docs/   /en/pricing/   /en/claude-code/   /en/codex/   (English)
                                      /ja/claude-code/   /ja/codex/   (Japanese: these two views only)

A view lists its languages in VIEW_LANGS; hreflang, the language switch and the sitemap name only
the ones it has. A link from a Japanese page to a view without Japanese leads to its English page.

Run after editing docs/site/index.src.html. Pass --android-version after publishing
an APK to update the download version and regenerate the pages.
"""

import argparse
import datetime
import html
import json
import pathlib
import re

SITE = pathlib.Path(__file__).resolve().parent.parent / "docs" / "site"
BASE = "https://linkshell.itool.tech/"
GITHUB = "https://github.com/LiuTianjie/LinkShell"
APP_STORE = "https://apps.apple.com/us/app/linkshell/id6761547516"
GITHUB_PAGES_REDIRECT = (
    '<script>if(location.hostname.endsWith("github.io"))location.replace("https://linkshell.itool.tech"'
    '+location.pathname.replace(/^\\/LinkShell/i,"")+location.search+location.hash)</script>'
)
PRODUCT_HUNT = "https://www.producthunt.com/products/linkshell"

LANGS = {
    "zh": {"prefix": "", "html": "zh-CN", "og": "zh_CN", "og_image": "assets/og.png"},
    "en": {"prefix": "en/", "html": "en", "og": "en_US", "og_image": "assets/og-en.png"},
    # No Japanese share image exists: the English one is the closer of the two.
    "ja": {"prefix": "ja/", "html": "ja", "og": "ja_JP", "og_image": "assets/og-en.png"},
}
VIEWS = {"home": "", "docs": "docs/", "pricing": "pricing/", "claude-code": "claude-code/", "codex": "codex/"}
# The languages each view is written in; the first is x-default.
VIEW_LANGS = {
    "home": ("zh", "en"),
    "docs": ("zh", "en"),
    "pricing": ("zh", "en"),
    "claude-code": ("zh", "en", "ja"),
    "codex": ("zh", "en", "ja"),
}
LANDING = ("claude-code", "codex")
# Where a page in one language sends a link to a view that isn't written in it.
FALLBACK = {"ja": "en"}
SWITCH_LABEL = {"zh": "中文", "en": "EN", "ja": "日本語"}

META = {
    ("zh", "home"): {
        "title": "LinkShell | 全端 AI 编程工作台：Mac / Windows 桌面端、网页版与手机掌控全部电脑",
        "description": "LinkShell 用一套全端加密工作台统一掌控你的全部电脑与 20+ 编程 AI。支持 Mac 与 Windows 桌面端、免安装浏览器工作台（gateway.itool.tech）、iPhone、Android 与 Apple Watch，内置原画质远程桌面与跨系统融合模式。核心开源免费自建，官方高速通道 ¥9.9/月起。",
        "keywords": "LinkShell, AI 编程工作台, Mac 桌面工作台, Windows 桌面工作台, 浏览器工作台, 网页端控制 Claude Code, 手机远程控制 Claude Code, Codex, Gemini CLI, 远程桌面, 融合模式, 跨电脑应用, 端到端加密, 自建网关",
        "image_alt": "LinkShell 全端工作台：Mac、Windows 桌面端、浏览器工作台与手机手表，统一掌控全部电脑与 AI",
    },
    ("zh", "docs"): {
        "title": "LinkShell 文档 | Mac / Windows 桌面端、浏览器工作台与自建指南",
        "description": "LinkShell 文档：下载 Mac / Windows 桌面端，打开免安装浏览器工作台，连接手机与手表，体验远程桌面、融合模式，以及一条命令自建私有中继。",
        "keywords": "LinkShell 文档, LinkShell 安装, Mac 桌面版, Windows 桌面版, 浏览器工作台, 自建网关, 远程桌面, 融合模式",
        "image_alt": "LinkShell 文档：一分钟配置全端 AI 与多电脑工作台",
    },
    ("zh", "pricing"): {
        "title": "LinkShell 定价 | 核心免费自建，LinkShell Pro 官方高速通道 ¥9.9/月起",
        "description": "LinkShell 全端全部功能支持免费自建。LinkShell Pro 提供零配置官方加密高速通道、开箱即用网页工作台与全端自动同步：¥49/年或 ¥9.9/月，全产品年包 ¥99/年，已含税。",
        "keywords": "LinkShell 定价, LinkShell Pro, iTool 会员, 官方高速通道, 浏览器工作台, 免费自建",
        "image_alt": "LinkShell 定价：自建免费，官方高速通道按需开通",
    },
    ("en", "home"): {
        "title": "LinkShell — Desktop, Browser & Mobile Workspace for Every Computer & AI",
        "description": "Command Claude Code, Codex, and 20+ coding agents from Mac, Windows, any web browser (gateway.itool.tech), iPhone, Android, or Apple Watch. Includes native remote desktop and cross-OS Fusion Mode. End-to-end encrypted and free to self-host.",
        "keywords": "LinkShell, AI coding workspace, Mac desktop app, Windows desktop app, browser workspace, web app for Claude Code, Codex remote control, 20+ coding agents, remote desktop, Fusion Mode, iOS, Android, Apple Watch, end-to-end encryption, self-hosted",
        "image_alt": "LinkShell workspace across Mac, Windows, browser, phone and watch: every computer and every AI within reach",
    },
    ("en", "docs"): {
        "title": "LinkShell Docs: Mac & Windows Desktop, Browser Workspace, Mobile & Self-Hosting",
        "description": "Install LinkShell on Mac, Windows or Linux, launch the zero-install browser workspace, pair iPhone, Android or Apple Watch, and configure remote desktop or Fusion Mode.",
        "keywords": "LinkShell docs, install LinkShell, Mac desktop, Windows desktop, browser workspace, self-hosted gateway, remote screen, Fusion Mode",
        "image_alt": "LinkShell docs: set up desktop, browser and mobile access in a minute",
    },
    ("en", "pricing"): {
        "title": "LinkShell Pricing: Free Forever Self-Hosted, or Pro Cloud Relay from $12/mo",
        "description": "Every feature across Mac, Windows, browser, phone and watch is free forever with your own server. LinkShell Pro adds the managed encrypted relay, instant browser workspace and high-speed remote desktop streaming for $12/mo or $99/yr — or unlock all 7 iTool apps for $199/yr.",
        "keywords": "LinkShell pricing, LinkShell Pro, browser workspace, official cloud relay, free self-hosted, All-Access Pass",
        "image_alt": "LinkShell pricing: self-host free forever or upgrade to Pro",
    },
    ("zh", "claude-code"): {
        "title": "手机远程控制 Claude Code：iPhone、Android 上审批和插话 | LinkShell",
        "description": "Claude Code 留在电脑上跑，你在 iPhone、Android 和 Apple Watch 上看回复、批准权限请求、往正在跑的一轮里插话。linkshell claude 在终端和手机之间接力，端到端加密，自建网关免费。",
        "keywords": "手机远程控制 Claude Code, Claude Code 手机, Claude Code iPhone, Claude Code 远程, Claude Code 审批, linkshell claude, Claude Code Android, Apple Watch",
        "image_alt": "LinkShell：在手机上跟进、批准和插话 Claude Code",
    },
    ("en", "claude-code"): {
        "title": "Claude Code Remote Control from iPhone and Android | LinkShell",
        "description": "Keep Claude Code running on your computer and control it from your phone: follow replies, approve permission requests from the Lock Screen or Apple Watch, and steer the running turn. End-to-end encrypted.",
        "keywords": "Claude Code remote control, Claude Code on phone, Claude Code iPhone, Claude Code mobile, approve Claude Code permissions, linkshell claude, Claude Code Android, Apple Watch",
        "image_alt": "LinkShell: follow, approve and steer Claude Code from your phone",
    },
    ("ja", "claude-code"): {
        "title": "iPhone で Claude Code を操作・承認 | LinkShell",
        "description": "Claude Code はパソコンで動かしたまま、iPhone・Android・Apple Watch から返信を追い、権限リクエストを承認し、実行中のターンに指示を送れます。通信はエンドツーエンドで暗号化されます。",
        "keywords": "Claude Code iPhone, iPhone で Claude Code を操作, Claude Code リモート操作, Claude Code スマホ, Claude Code 承認, linkshell claude, Apple Watch",
        "image_alt": "LinkShell：iPhone から Claude Code を追い、承認し、指示を送る",
    },
    ("zh", "codex"): {
        "title": "手机上用 Codex：iPhone 审批、插话和 Computer Use | LinkShell",
        "description": "Codex 留在电脑上跑，linkshell codex 让终端和手机同时在线：在 iPhone、Android 和 Apple Watch 上看进度、批准请求、插话，还能让 Codex 操作 Mac 上的浏览器和应用。端到端加密。",
        "keywords": "Codex 手机, 手机远程控制 Codex, Codex iPhone, Codex 审批, linkshell codex, Codex Computer Use, Codex Android, Apple Watch",
        "image_alt": "LinkShell：在手机上跟进、批准和插话 Codex",
    },
    ("en", "codex"): {
        "title": "Codex on Your Phone: Approve and Steer Codex from iPhone | LinkShell",
        "description": "Run Codex on your computer and stay in the loop from iPhone, Android or Apple Watch: approve requests, steer the running turn and watch Computer Use live. The terminal and the phone stay live together.",
        "keywords": "Codex on phone, Codex iPhone, approve Codex from iPhone, Codex mobile, Codex remote control, linkshell codex, Codex Computer Use, Codex Android",
        "image_alt": "LinkShell: follow, approve and steer Codex from your phone",
    },
    ("ja", "codex"): {
        "title": "iPhone で Codex を操作・承認 | LinkShell",
        "description": "Codex はパソコンで動かしたまま、iPhone・Android・Apple Watch から進み具合を追い、リクエストを承認し、実行中のターンに指示を送れます。Computer Use の画面もライブで見られます。",
        "keywords": "Codex iPhone, iPhone で Codex を操作, Codex スマホ, Codex 承認, Codex リモート操作, linkshell codex, Codex Computer Use",
        "image_alt": "LinkShell：iPhone から Codex を追い、承認し、指示を送る",
    },
}

APP_DESCRIPTION = {
    "zh": "全端加密 AI 编程与多电脑控制工作台：支持 Mac / Windows 原生桌面端、免安装浏览器工作台（gateway.itool.tech）、iPhone、Android 与 Apple Watch，内置 20+ 编程 AI、原画质远程桌面、跨系统融合模式、终端与本地网页预览。核心开源，可免费自建。",
    "en": "End-to-end encrypted multi-machine AI coding workspace across Mac, Windows, any web browser (gateway.itool.tech), iPhone, Android and Apple Watch. Built-in support for 20+ coding agents, native remote desktop, cross-OS Fusion Mode, real terminals and local web previews. Open-source core, free to self-host.",
    "ja": "Mac・Windows デスクトップ、インストール不要のブラウザワークスペース、iPhone・Android・Apple Watch からパソコン上のコーディングエージェント（Claude Code、Codex、Gemini CLI、GitHub Copilot など 20 種類以上）とリモートデスクトップを操作。エンドツーエンド暗号化、セルフホスト無料。",
}
FEATURE_LIST = {
    "zh": [
        "Mac（Apple Silicon / Intel）与 Windows（x64 / ARM64）原生桌面工作台",
        "免安装端到端加密浏览器工作台（https://gateway.itool.tech/）",
        "内置 20+ 主流编程 AI（Claude Code、Codex、Gemini CLI、Antigravity、Copilot、Cursor、Grok、Qwen Code、Kimi Code、TRAE、DeepSeek 等）",
        "跨电脑融合模式（Mac ↔ Mac 与 Mac ↔ Windows 独立应用窗口与跨机剪贴板）",
        "原画质硬件加速远程桌面、桌面声音同步、拖拽传文件与 Windows 虚拟屏支持",
        "iPhone、iPhone Duo 折叠双栏、Android 与 Apple Watch 锁屏与腕上审批",
    ],
    "en": [
        "Native Mac (Apple Silicon & Intel) and Windows (x64 & ARM64) Desktop Workspace",
        "Zero-install end-to-end encrypted Browser Workspace (https://gateway.itool.tech/)",
        "20+ built-in coding agents including Claude Code, Codex, Gemini CLI, Antigravity, GitHub Copilot, Cursor, Grok, OpenCode, Cline, Kilo Code, Qwen Code, Kimi Code, TRAE, DeepSeek and GLM",
        "Cross-OS Fusion Mode for standalone remote app windows in Dock/Taskbar with shared clipboard",
        "Hardware-accelerated native Remote Desktop with system audio, drag-and-drop file upload and Windows virtual display",
        "iPhone, iPhone Duo dual-pane, Android and Apple Watch Lock Screen approvals and mid-turn steering",
    ],
    "ja": [
        "Mac・Windows ネイティブデスクトップワークスペース",
        "インストール不要・エンドツーエンド暗号化ブラウザワークスペース（https://gateway.itool.tech/）",
        "Claude Code・Codex・Gemini CLI・Cursor・GitHub Copilot など 20 以上のエージェントに対応",
        "リモートデスクトップ・Fusion モード・ターミナル・ローカルプレビュー",
        "iPhone・Android・Apple Watch からのリアルタイム承認と指示",
    ],
}
CRUMB = {
    "zh": {"home": "首页", "docs": "文档", "pricing": "定价", "claude-code": "Claude Code", "codex": "Codex"},
    "en": {"home": "Home", "docs": "Docs", "pricing": "Pricing", "claude-code": "Claude Code", "codex": "Codex"},
    # Japanese has no home page of its own: the crumb leads to the English one, by name.
    "ja": {"home": "LinkShell", "claude-code": "Claude Code", "codex": "Codex"},
}
FILM = {
    # The cuts' first publication (git history) and their length (49.9 s).
    "zh": {"name": "LinkShell 介绍片", "video": "assets/promo/linkshell-2.0.mp4", "still": "assets/promo/film.jpg", "uploaded": "2026-09-30T22:36:03-07:00"},
    "en": {"name": "LinkShell film", "video": "assets/promo/linkshell-en.mp4", "still": "assets/promo/film-en.jpg", "uploaded": "2026-10-20T05:29:57+08:00"},
}
THEME_LABEL = {"zh": "切换浅色或深色模式", "en": "Toggle light / dark", "ja": "ライトモードとダークモードを切り替え"}

CJK = re.compile(r"[　-鿿＀-￯]")
KANA = re.compile(r"[぀-ヿ]")
LANG_TAG = re.compile(r'<(/?)(span|a)(?=[\s>])([^>]*)>')
RAW = re.compile(r"(<script\b.*?</script>|<style\b.*?</style>)", re.S)


def written_in(lang: str, view: str) -> str:
    """The language a link to `view` from a page in `lang` leads to."""
    return lang if lang in VIEW_LANGS[view] else FALLBACK[lang]


def url(lang: str, view: str) -> str:
    return BASE + LANGS[lang]["prefix"] + VIEWS[view]


def rel(lang: str, view: str) -> str:
    """The page's root-relative address (safe even when crawlers ignore <base>)."""
    return "/" + LANGS[lang]["prefix"] + VIEWS[view]


def others(lang: str, view: str) -> list:
    """The view's other languages, in VIEW_LANGS order."""
    return [code for code in VIEW_LANGS[view] if code != lang]


def replace_one(pattern: str, replacement: str, text: str, flags: int = 0) -> str:
    result, count = re.subn(pattern, lambda _: replacement, text, count=1, flags=flags)
    if count != 1:
        raise SystemExit(f"pattern not found: {pattern}")
    return result


def pick_language(markup: str, lang: str) -> str:
    """Drops every element in the other language and unwraps this language's spans."""

    def chunk(text: str) -> str:
        out, stack, last = [], [], 0
        for match in LANG_TAG.finditer(text):
            dropping = "drop" in stack
            if not dropping:
                out.append(text[last:match.start()])
            last = match.end()
            closing, name, attrs = match.group(1), match.group(2), match.group(3)
            if closing:
                action = stack.pop()
                if not dropping and action == "keep":
                    out.append(match.group(0))
                continue
            found = re.search(r'\slang="(zh|en|ja)"', attrs)
            if not found:
                stack.append("keep")
                if not dropping:
                    out.append(match.group(0))
            elif found.group(1) != lang:
                stack.append("drop")
            elif name == "span" and attrs.strip() == found.group(0).strip():
                stack.append("unwrap")
            else:
                stack.append("keep")
                if not dropping:
                    out.append(f"<{name}{attrs.replace(found.group(0), '')}>")
        if stack:
            raise SystemExit("unbalanced <span>/<a> in index.src.html")
        out.append(text[last:])
        return "".join(out)

    parts = RAW.split(markup)
    return "".join(part if i % 2 else chunk(part) for i, part in enumerate(parts))


def pick_attributes(markup: str, lang: str) -> str:
    """alt / aria-label written "中文 / English" (or "中文 / English / 日本語") keep this language's part.

    A Japanese page reads the English part of a value that has no Japanese one."""

    def one(match: re.Match) -> str:
        value = match.group(2)
        if " / " not in value:
            return match.group(0)
        parts = value.split(" / ")
        if len(parts) == 3 and CJK.search(parts[0]) and not CJK.search(parts[1]) and KANA.search(parts[2]):
            return f'{match.group(1)}="{parts[("zh", "en", "ja").index(lang)]}"'
        zh, en = value.split(" / ", 1)
        if not CJK.search(zh) or CJK.search(en):
            return match.group(0)
        return f'{match.group(1)}="{zh if lang == "zh" else en}"'

    return re.sub(r'\b(alt|aria-label)="([^"]*)"', one, markup)


def text_of(fragment: str) -> str:
    return re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]+>", "", fragment))).strip()


def faq(page: str, view: str) -> list:
    if view == "docs":
        section = page[page.index('<h2 id="d-faq">'):page.index("</article>")]
    elif view == "home" and 'id="home-faq"' in page:
        section = page[page.index('id="home-faq"'):]
        section = section[:section.index("</section>")]
    elif view == "pricing" or view in LANDING:
        section = page[page.index('<section class="faq'):]
        section = section[:section.index("</section>")]
    else:
        return []
    pairs = re.findall(r"<h3>(.*?)</h3>\s*<p>(.*?)</p>", section, re.S)
    if not pairs:
        pairs = re.findall(r"<summary[^>]*>(.*?)</summary>\s*(?:<div[^>]*>)?\s*<p[^>]*>(.*?)</p>", section, re.S)
    return [(text_of(q), text_of(a)) for q, a in pairs]


def structured_data(lang: str, view: str, page: str) -> dict:
    meta, here = META[(lang, view)], url(lang, view)
    org = {"@id": BASE + "#organization"}
    software_id = BASE + "#software"
    graph = [
        {
            "@type": "Organization",
            "@id": BASE + "#organization",
            "name": "LinkShell",
            "url": BASE,
            "logo": {"@type": "ImageObject", "url": BASE + "assets/icon-512.png", "width": 512, "height": 512},
            "sameAs": [
                GITHUB,
                PRODUCT_HUNT,
                APP_STORE,
                "https://www.itool.tech/en",
                "https://stupidmirror.itool.tech/",
            ],
        },
        {
            "@type": "WebSite",
            "@id": BASE + "#website",
            "url": BASE,
            "name": "LinkShell",
            "inLanguage": ["zh-CN", "en"],
            "publisher": org,
        },
    ]
    webpage = {
        "@type": "WebPage",
        "@id": here + "#webpage",
        "url": here,
        "name": meta["title"],
        "description": meta["description"],
        "inLanguage": LANGS[lang]["html"],
        "isPartOf": {"@id": BASE + "#website"},
        "speakable": {"@type": "SpeakableSpecification", "cssSelector": ["h1", ".hero .lead"]},
        "primaryImageOfPage": {"@type": "ImageObject", "url": BASE + LANGS[lang]["og_image"], "width": 1200, "height": 630},
    }
    if view == "home":
        webpage["about"] = {"@id": software_id}
    else:
        if view in LANDING:
            webpage["about"] = {"@id": software_id}
        webpage["breadcrumb"] = {"@id": here + "#breadcrumb"}
        graph.append({
            "@type": "BreadcrumbList",
            "@id": here + "#breadcrumb",
            "itemListElement": [
                {"@type": "ListItem", "position": 1, "name": CRUMB[lang]["home"], "item": url(written_in(lang, "home"), "home")},
                {"@type": "ListItem", "position": 2, "name": CRUMB[lang][view], "item": here},
            ],
        })
    graph.append(webpage)

    if view in ("home", "pricing") or view in LANDING:
        site = lambda target: url(written_in(lang, target), target)
        pricing = site("pricing")
        # www and a locale up front: the bare domain costs two redirects. itool.tech has no Japanese.
        # checkout= opens that plan's payment once the visitor is signed in.
        buy = f"https://www.itool.tech/{'zh' if lang == 'zh' else 'en'}/pro?product=linkshell&{'method=creem&' if lang != 'zh' else ''}checkout="
        buy_bundle = f"https://www.itool.tech/{'zh' if lang == 'zh' else 'en'}/pro?product=bundle&{'method=creem&' if lang != 'zh' else ''}checkout=yearly"
        currency, monthly_price, yearly_price, bundle_price = ("USD", "12", "99", "199") if lang != "zh" else ("CNY", "9.9", "49", "99")
        graph.append({
            "@type": "SoftwareApplication",
            "@id": software_id,
            "name": "LinkShell",
            "description": APP_DESCRIPTION[lang],
            "applicationCategory": "DeveloperApplication",
            "operatingSystem": "macOS, Windows, Web Browser, iOS, Android, watchOS, Linux",
            "featureList": FEATURE_LIST[lang],
            "url": site("home"),
            "downloadUrl": site("docs") + "#d-install",
            "installUrl": APP_STORE,
            "softwareHelp": {"@type": "CreativeWork", "url": site("docs")},
            "image": BASE + LANGS[lang]["og_image"],
            "screenshot": [BASE + p for p in ("assets/promo/clip-follow.jpg", "assets/promo/lock-screen.jpg", "assets/promo/clip-queue.jpg", "assets/promo/clip-screen.jpg")],
            "license": "https://opensource.org/licenses/MIT",
            "isAccessibleForFree": True,
            "publisher": org,
            "offers": [
                {"@type": "Offer", "name": "Free (Self-Hosted)", "price": "0", "priceCurrency": currency, "url": pricing},
                {
                    "@type": "Offer", "name": "LinkShell Pro (monthly)", "price": monthly_price, "priceCurrency": currency, "url": buy + "monthly",
                    "priceSpecification": {"@type": "UnitPriceSpecification", "price": monthly_price, "priceCurrency": currency, "billingDuration": "P1M", "valueAddedTaxIncluded": True},
                },
                {
                    "@type": "Offer", "name": "LinkShell Pro (yearly)", "price": yearly_price, "priceCurrency": currency, "url": buy + "yearly",
                    "priceSpecification": {"@type": "UnitPriceSpecification", "price": yearly_price, "priceCurrency": currency, "billingDuration": "P1Y", "valueAddedTaxIncluded": True},
                },
                {
                    "@type": "Offer", "name": "All-Access Annual Pass", "price": bundle_price, "priceCurrency": currency, "url": buy_bundle,
                    "priceSpecification": {"@type": "UnitPriceSpecification", "price": bundle_price, "priceCurrency": currency, "billingDuration": "P1Y", "valueAddedTaxIncluded": True},
                },
            ],
        })
    if view == "home":
        graph.append({
            "@type": "WebApplication",
            "@id": BASE + "#web-app",
            "name": "LinkShell Browser Workspace",
            "url": "https://gateway.itool.tech/",
            "applicationCategory": "DeveloperApplication",
            "operatingSystem": "Any (Chrome, Safari, Edge, Firefox)",
            "browserRequirements": "Requires a modern web browser (Chrome, Safari, Edge, or Firefox)",
            "isAccessibleForFree": True,
            "isPartOf": {"@id": software_id},
            "offers": {"@type": "Offer", "price": "0", "priceCurrency": "USD"},
        })
        graph.append({
            "@type": "MobileApplication",
            "@id": BASE + "#ios-app",
            "name": "LinkShell",
            "operatingSystem": "iOS 16.4 or later",
            "applicationCategory": "UtilitiesApplication",
            "installUrl": APP_STORE,
            "url": APP_STORE,
            "isPartOf": {"@id": software_id},
            "offers": {"@type": "Offer", "price": "0", "priceCurrency": "USD"},
        })
        film = FILM[lang]
        still_alt = re.search(r'<img src="[^"]*film[^"]*"[^>]*alt="([^"]*)"', page)
        graph.append({
            "@type": "VideoObject",
            "@id": here + "#film",
            "name": film["name"],
            "description": html.unescape(still_alt.group(1)) if still_alt else meta["image_alt"],
            "thumbnailUrl": BASE + film["still"],
            "contentUrl": BASE + film["video"],
            "uploadDate": film["uploaded"],
            "duration": "PT50S",
            "inLanguage": LANGS[lang]["html"],
            "publisher": org,
        })
    questions = faq(page, view)
    if questions:
        graph.append({
            "@type": "FAQPage",
            "@id": here + "#faq",
            "inLanguage": LANGS[lang]["html"],
            "mainEntity": [{"@type": "Question", "name": q, "acceptedAnswer": {"@type": "Answer", "text": a}} for q, a in questions],
        })
    return {"@context": "https://schema.org", "@graph": graph}


def head(lang: str, view: str, page: str) -> str:
    meta, here = META[(lang, view)], url(lang, view)
    e = lambda value: html.escape(value, quote=True)
    image = BASE + LANGS[lang]["og_image"]
    lines = [
        f"<title>{e(meta['title'])}</title>",
        f'<meta name="description" content="{e(meta["description"])}" />',
        f'<meta name="keywords" content="{e(meta["keywords"])}" />',
        '<meta name="robots" content="index,follow,max-image-preview:large,max-snippet:-1,max-video-preview:-1" />',
        '<meta name="applicable-device" content="pc,mobile" />',
        '<meta http-equiv="Cache-Control" content="no-transform" />',
        f'<link rel="canonical" href="{here}" />',
        *(f'<link rel="alternate" hreflang="{LANGS[code]["html"]}" href="{url(code, view)}" />' for code in VIEW_LANGS[view]),
        f'<link rel="alternate" hreflang="x-default" href="{url(VIEW_LANGS[view][0], view)}" />',
        '<meta property="og:type" content="website" />',
        '<meta property="og:site_name" content="LinkShell" />',
        f'<meta property="og:title" content="{e(meta["title"])}" />',
        f'<meta property="og:description" content="{e(meta["description"])}" />',
        f'<meta property="og:url" content="{here}" />',
        f'<meta property="og:image" content="{image}" />',
        '<meta property="og:image:type" content="image/png" />',
        '<meta property="og:image:width" content="1200" />',
        '<meta property="og:image:height" content="630" />',
        f'<meta property="og:image:alt" content="{e(meta["image_alt"])}" />',
        f'<meta property="og:locale" content="{LANGS[lang]["og"]}" />',
        *(f'<meta property="og:locale:alternate" content="{LANGS[code]["og"]}" />' for code in others(lang, view)),
        '<meta name="twitter:card" content="summary_large_image" />',
        f'<meta name="twitter:title" content="{e(meta["title"])}" />',
        f'<meta name="twitter:description" content="{e(meta["description"])}" />',
        f'<meta name="twitter:image" content="{image}" />',
        f'<meta name="twitter:image:alt" content="{e(meta["image_alt"])}" />',
    ]
    if view == "home":
        lines += []
    data = json.dumps(structured_data(lang, view, page), ensure_ascii=False, indent=2).replace("</", "<\\/")
    lines.append('<script type="application/ld+json">\n' + data + "\n</script>")
    return "\n".join("  " + line for line in lines) + "\n"


def build(source: str, lang: str, view: str) -> str:
    page = source
    # One view per address.
    for other in VIEWS:
        if other != view:
            # (The landing views sit last, so dropping them leaves the gap before the footer as it was.)
            page = replace_one(r'\n  <!-- ═+ %s ═+ -->\n  <main class="page" data-page="%s">.*?\n  </main>\n' % (other.upper(), other), "" if other in LANDING else "\n", page, re.S)
    page = page.replace(f'<main class="page" data-page="{view}">', f'<main class="page visible" data-page="{view}">')
    # Styles a view keeps to itself, so the other pages stay as they are.
    def scoped(match: re.Match) -> str:
        return match.group(0).replace(match.group(1), "") if view in match.group(2).split() else ""
    page = re.sub(r'  <style( data-views="([^"]*)")>.*?</style>\n', scoped, page, flags=re.S)
    if view != "home":
        # Drop optional home-only duo viewer references when present.
        page = re.sub(r'  <link rel="stylesheet" href="assets/duo/viewer\.css[^"]*" />\n', "", page, count=1)
        page = re.sub(r'  <script src="assets/duo/viewer\.js[^"]*" defer></script>\n', "", page, count=1)

    # One language per address.
    page = pick_language(page, lang)
    page = pick_attributes(page, lang)
    page = page.replace('aria-label="Toggle light / dark"', f'aria-label="{THEME_LABEL[lang]}"')
    if lang != "zh":
        # English stills (Japanese pages have none of their own).
        page = re.sub(r'(src|srcset)="([^"]*)" data-en="([^"]*)"', r'\1="\3"', page)
    else:
        page = re.sub(r' data-en="[^"]*"', "", page)
    # Rewrite all internal page links to root-relative paths (/docs/, /en/docs/, ...) so
    # crawlers that ignore <base> cannot walk into recursive paths like /docs/claude-code/docs/...
    targets = {path or "./": name for name, path in VIEWS.items()}
    pattern = "|".join(re.escape(path) for path in sorted(targets, key=len, reverse=True))
    page = re.sub(
        r'href="(%s)' % pattern,
        lambda m: 'href="/' + LANGS[written_in(lang, targets[m.group(1)])]["prefix"] + ("" if m.group(1) == "./" else m.group(1)),
        page,
    )
    page = page.replace('href="assets/', 'href="/assets/')
    page = page.replace('href="site.webmanifest"', 'href="/site.webmanifest"')
    # Every page links the other of Chinese and English (a Japanese page: English); a view with
    # Japanese links its third language too, a switch that gives way on narrow screens.
    other = "en" if lang == "zh" else "zh"
    first = "en" if lang == "ja" else other
    switches = [first] + [code for code in others(lang, view) if code != first]

    def switch(code: str, primary: bool) -> str:
        names = 'class="lang-switch" id="lang-toggle"' if primary else 'class="lang-switch lang-more"'
        html_lang = LANGS[code]["html"]
        return f'<a {names} href="{rel(code, view)}" hreflang="{html_lang}" lang="{html_lang}">{SWITCH_LABEL[code]}</a>'

    page = replace_one(
        r'<a class="lang-switch" id="lang-toggle" href="[^"]*">[^<]*</a>',
        "".join(switch(code, i == 0) for i, code in enumerate(switches)),
        page,
    )

    depth = (LANGS[lang]["prefix"] + VIEWS[view]).count("/")
    # data-alt is where a visitor who chose the first switch's language goes; data-alt-<lang>
    # names a view's other languages (Japanese, or Chinese from a Japanese page).
    extra = "".join(f' data-alt-{code}="{rel(code, view)}"' for code in switches[1:])
    page = replace_one(
        r'<html lang="zh-CN" data-lang="zh">',
        f'<html lang="{LANGS[lang]["html"]}" data-lang="{lang}" data-product="linkshell" data-prefix="{LANGS[lang]["prefix"]}" data-alt="{rel(first, view)}"{extra}>',
        page,
    )
    if depth:
        page = replace_one(r'<meta charset="UTF-8" />', '<meta charset="UTF-8" />\n  <base href="/" />', page)
    page = replace_one(r"  <!-- seo:start.*?<!-- seo:end -->\n", head(lang, view, page), page, re.S)
    # GitHub Pages keeps publishing docs/site for install.sh and the desktop update feeds but cannot
    # send a 301, so a page opened there moves the visitor to the site's own host.
    page = replace_one(r'<meta charset="UTF-8" />', '<meta charset="UTF-8" />\n  ' + GITHUB_PAGES_REDIRECT, page)
    return page


NOT_FOUND = """<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  {redirect}
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>页面不存在 · Page not found | LinkShell</title>
  <meta name="robots" content="noindex" />
  <meta name="theme-color" content="#09090b" />
  <base href="/" />
  <link rel="icon" type="image/png" sizes="32x32" href="/assets/favicon-32.png" />
  <link rel="apple-touch-icon" sizes="180x180" href="/assets/apple-touch-icon.png" />
  <style>
    /* Served for any missing address, at any depth: all links stay root-relative. */
    :root { color-scheme: dark; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #09090b; color: #f4f4f5;
      font: 16px/1.6 "Geist", -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Segoe UI", sans-serif; }
    main { max-width: 560px; padding: 32px 24px; }
    img { border-radius: 10px; }
    h1 { margin: 24px 0 8px; font-size: 32px; line-height: 1.2; letter-spacing: -.03em; font-weight: 600; }
    p { margin: 0 0 6px; color: #a1a1aa; }
    nav { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 28px; }
    a { display: inline-flex; align-items: center; height: 42px; padding: 0 18px; border-radius: 12px; border: 1px solid rgba(255,255,255,.14); background: #111113; color: #f4f4f5; font-size: 14px; font-weight: 500; text-decoration: none; }
    a:hover, a:focus-visible { background: #18181b; }
    a.primary { background: #f4f4f5; border-color: transparent; color: #09090b; font-weight: 600; }
  </style>
</head>
<body>
  <main>
    <img src="/assets/icon-192.png" alt="" width="48" height="48" />
    <h1>页面不存在 <span lang="en">· Page not found</span></h1>
    <p>这个地址没有内容，可能已经移动。</p>
    <p lang="en">Nothing lives at this address; it may have moved.</p>
    <nav>
      <a class="primary" href="/">LinkShell 首页</a>
      <a href="https://gateway.itool.tech/">网页工作台 ↗</a>
      <a href="/docs/">文档</a>
      <a href="/pricing/">定价</a>
      <a href="/en/" lang="en">English</a>
    </nav>
  </main>
</body>
</html>
"""


def page_images(page: str, lang: str) -> list:
    """The page's share image and the content images it shows, against the site root."""
    found = [LANGS[lang]["og_image"]]
    for src in re.findall(r'<img\b[^>]*?\ssrc="(assets/[^"?#]+)"', page):
        if src not in found and not src.startswith("assets/duo/"):
            found.append(src)
    return found


def release_version(version: str) -> tuple:
    if not re.fullmatch(r"\d+\.\d+\.\d+", version):
        raise ValueError(f"invalid Android release version: {version}")
    return tuple(map(int, version.split(".")))


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--android-version", metavar="X.Y.Z", help="Sync a published Android APK into the download links")
    args = parser.parse_args()

    source = (SITE / "index.src.html").read_text(encoding="utf-8")
    mobile_path = SITE / "mobile-release.json"
    mobile = json.loads(mobile_path.read_text(encoding="utf-8"))
    version = mobile["version"]
    try:
        current = release_version(version)
        # Retrying an older release should not send website visitors to an older APK.
        if args.android_version and release_version(args.android_version) > current:
            version = args.android_version
    except ValueError as error:
        parser.error(str(error))

    source = source.replace("{{IOS_APP_STORE}}", APP_STORE)
    source = source.replace("{{ANDROID_APK}}", f"{GITHUB}/releases/download/v{version}/LinkShell-{version}.apk")
    sitemap = SITE / "sitemap.xml"
    previous = dict(re.findall(r"<loc>([^<]*)</loc>.*?<lastmod>([^<]*)</lastmod>", sitemap.read_text(encoding="utf-8"), re.S)) if sitemap.exists() else {}
    today = datetime.date.today().isoformat()
    entries = []
    for view in VIEWS:
        for lang in VIEW_LANGS[view]:
            out = SITE / (LANGS[lang]["prefix"] + VIEWS[view]) / "index.html"
            page = build(source, lang, view)
            unchanged = out.exists() and out.read_text(encoding="utf-8") == page
            out.parent.mkdir(parents=True, exist_ok=True)
            out.write_text(page, encoding="utf-8")
            print(f"wrote {out.relative_to(SITE.parent.parent)}")
            # A page keeps its date until its content changes.
            entries.append((url(lang, view), previous.get(url(lang, view)) if unchanged and url(lang, view) in previous else today, view, page_images(page, lang)))

    alternates = lambda view: "".join(
        f'\n    <xhtml:link rel="alternate" hreflang="{code}" href="{url(lang, view)}" />'
        for code, lang in [(LANGS[lang]["html"], lang) for lang in VIEW_LANGS[view]] + [("x-default", VIEW_LANGS[view][0])]
    )
    images = lambda found: "".join(f"\n    <image:image><image:loc>{BASE + src}</image:loc></image:image>" for src in found)
    body = "".join(f"  <url>\n    <loc>{loc}</loc>\n    <lastmod>{mod}</lastmod>{images(found)}{alternates(view)}\n  </url>\n" for loc, mod, view, found in entries)
    sitemap.write_text(
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">\n'
        f"{body}</urlset>\n",
        encoding="utf-8",
    )
    print(f"wrote {sitemap.relative_to(SITE.parent.parent)} ({len(entries)} pages)")
    (SITE / "404.html").write_text(NOT_FOUND.replace("{redirect}", GITHUB_PAGES_REDIRECT), encoding="utf-8")
    print("wrote docs/site/404.html")
    if mobile["version"] != version:
        mobile["version"] = version
        mobile_path.write_text(json.dumps(mobile, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
