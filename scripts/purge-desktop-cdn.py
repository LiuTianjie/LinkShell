"""Runs inside Luma Control; refresh only LinkShell's mutable desktop update feeds on downloads.itool.tech."""
import json
from luma.control.state import load_state
from luma.cdn import AliyunClient, esa_credentials, purge_esa

state = load_state()
client = AliyunClient(*esa_credentials(state))
site_id = state["cdnSites"]["itool.tech"]["siteId"]
paths = [
    "/linkshell/appcast-arm64.xml",
    "/linkshell/appcast-x64.xml",
    "/linkshell/latest-win-x64.json",
    "/linkshell/latest-win-arm64.json",
]
tasks = purge_esa(client, site_id=site_id, domain="downloads.itool.tech", paths=paths)
print(json.dumps({"product": "linkshell", "paths": paths, "refresh_tasks": tasks}))
