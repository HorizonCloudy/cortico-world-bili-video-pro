#!/usr/bin/env python3
"""One browser-use task inside the Bilibili window.

Reads one JSON job on stdin:
    {"task": str, "cdpUrl": str, "model": str, "apiKey": str, "maxSteps": int}

Writes one JSON line on stdout:
    {"ok": true, "result": str}  or  {"ok": false, "error": str}

The window belongs to the pet; this process only attaches over CDP, so it is
stateless and the world stays in charge of the browser.
"""
import json
import os
import sys


def fail(message):
    print(json.dumps({"ok": False, "error": message}, ensure_ascii=False), flush=True)
    return 0


def main():
    try:
        job = json.load(sys.stdin)
    except Exception as exc:
        return fail("任务参数不是合法 JSON：%s" % exc)

    api_key = str(job.get("apiKey") or "").strip()
    if api_key:
        os.environ["BROWSER_USE_API_KEY"] = api_key

    try:
        from browser_use import Agent, Browser
    except Exception as exc:
        return fail("browser-use 没装好：%s（先 pip install 'browser-use==1.0.12'）" % exc)

    cdp_url = str(job.get("cdpUrl") or "").strip()
    if not cdp_url:
        return fail("没有可用的浏览器调试地址：Agent 只能接 chrome 或 playwright-chromium 引擎")

    try:
        browser = Browser(cdp_url=cdp_url)
        kwargs = {}
        model = str(job.get("model") or "").strip()
        if model:
            kwargs["llm"] = model
        max_steps = int(job.get("maxSteps") or 0)
        if max_steps:
            kwargs["max_steps"] = max_steps
        agent = Agent(str(job.get("task") or ""), browser=browser, **kwargs)
        result = agent.run_sync()
        print(json.dumps({"ok": True, "result": str(result.final_result())}, ensure_ascii=False), flush=True)
        return 0
    except TypeError as exc:
        return fail("browser-use 版本接口不匹配：%s（按官方说明钉 1.0.12）" % exc)
    except Exception as exc:
        return fail("browser-use 运行失败：%s" % exc)


if __name__ == "__main__":
    sys.exit(main())
