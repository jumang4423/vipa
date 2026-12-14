"""Single-owner OAuth with PKCE. Only a local operator can approve a pairing."""

import base64
import hashlib
import hmac
import json
import re
import secrets
import time
from urllib.parse import urlencode, urlsplit

import store as s
from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse

router = APIRouter()


def base():
    return s.conf()["url"]


def deny():
    raise HTTPException(400, "Invalid authorization")


def token():
    return secrets.token_urlsafe(32)


def put(c, k, d, ttl):
    c.execute("delete from oauth where expires<?", (time.time(),))
    c.execute(
        "insert or replace into oauth values(?,?,?)", (k, s.dump(d), time.time() + ttl)
    )


def get(c, k, pop=False):
    r = c.execute(
        "select data from oauth where key=? and expires>?", (k, time.time())
    ).fetchone()
    if not r:
        deny()
    if pop:
        c.execute("delete from oauth where key=?", (k,))
    return json.loads(r[0])


def valid(request):
    h = request.headers.get("authorization", "")
    if not h.startswith("Bearer "):
        return False
    with s.db() as c:
        return bool(
            c.execute(
                "select 1 from oauth where key=? and expires>?",
                ("access:" + s.digest(h[7:]), time.time()),
            ).fetchone()
        )


@router.get("/.well-known/oauth-protected-resource/mcp")
@router.get("/.well-known/oauth-protected-resource")
def resource():
    return dict(
        resource=base() + "/mcp",
        authorization_servers=[base()],
        scopes_supported=["vipa"],
    )


@router.get("/.well-known/oauth-authorization-server")
def issuer():
    b = base()
    return dict(
        issuer=b,
        authorization_endpoint=b + "/authorize",
        token_endpoint=b + "/token",
        registration_endpoint=b + "/register",
        response_types_supported=["code"],
        grant_types_supported=["authorization_code", "refresh_token"],
        code_challenge_methods_supported=["S256"],
        token_endpoint_auth_methods_supported=["none"],
        scopes_supported=["vipa"],
    )


@router.post("/register", status_code=201)
async def register(req: Request):
    try:
        data = await req.json()
    except ValueError:
        deny()
    uris = data.get("redirect_uris") if isinstance(data, dict) else None
    if not isinstance(uris, list) or not 1 <= len(uris) <= 10:
        deny()
    for uri in uris:
        if not isinstance(uri, str):
            deny()
        try:
            u = urlsplit(uri)
        except ValueError:
            deny()
        if (
            u.scheme != "https"
            or u.netloc not in ("chatgpt.com", "chat.openai.com", "platform.openai.com")
            or u.fragment
            or "\\" in uri
        ):
            deny()
    cid = token()
    with s.db(True) as c:
        put(c, "client:" + cid, uris, 86400 * 365)
    return dict(
        client_id=cid,
        redirect_uris=uris,
        grant_types=["authorization_code", "refresh_token"],
        response_types=["code"],
        token_endpoint_auth_method="none",
        scope="vipa",
    )


@router.get("/authorize")
def authorize(
    client_id: str,
    redirect_uri: str,
    state: str,
    code_challenge: str,
    code_challenge_method: str,
    response_type: str,
    resource: str = "",
):
    if (
        response_type != "code"
        or code_challenge_method != "S256"
        or not re.fullmatch("[a-zA-Z0-9_-]{43}", code_challenge)
        or (resource and resource != base() + "/mcp")
    ):
        deny()
    nonce = token()
    with s.db(True) as c:
        if redirect_uri not in get(c, "client:" + client_id):
            deny()
        put(
            c,
            "pending:" + s.digest(nonce),
            [client_id, redirect_uri, code_challenge, state],
            600,
        )
    label = s.digest(nonce)[:12]
    return HTMLResponse(
        f"""<meta charset=utf-8><title>VIPA</title><h2>VIPA · ChatGPT</h2>
    <p>Match this code on your Mac before continuing: {label}</p>
    <form method=post action=/finish><input type=hidden name=ref value="{nonce}"><button>Continue</button></form>""",
        headers={
            "Cache-Control": "no-store",
            "Content-Security-Policy": "default-src 'none'; form-action 'self' https://chatgpt.com https://chat.openai.com; frame-ancestors 'none'",
        },
    )


def approve(label):
    if not re.fullmatch("[0-9a-f]{12}", label):
        deny()
    with s.db(True) as c:
        rows = c.execute(
            "select key from oauth where key like ? and expires>?",
            ("pending:" + label + "%", time.time()),
        ).fetchall()
        if len(rows) != 1:
            deny()
        put(c, "approved:" + rows[0][0].split(":")[1], True, 120)


@router.post("/finish")
async def finish(req: Request):
    ref = (await req.form()).get("ref")
    if not isinstance(ref, str) or not ref:
        deny()
    key = s.digest(ref)
    with s.db(True) as c:
        get(c, "approved:" + key, True)
        cid, uri, ch, state = get(c, "pending:" + key, True)
        code = token()
        put(c, "code:" + s.digest(code), [cid, uri, ch], 90)
    return RedirectResponse(
        uri + ("&" if "?" in uri else "?") + urlencode(dict(code=code, state=state)),
        303,
    )


@router.post("/token")
async def exchange(req: Request):
    f = await req.form()
    with s.db(True) as c:
        if f.get("grant_type") == "authorization_code":
            cid, uri, ch = get(c, "code:" + s.digest(f.get("code", "")), True)
            expected = (
                base64.urlsafe_b64encode(
                    hashlib.sha256(f.get("code_verifier", "").encode()).digest()
                )
                .decode()
                .rstrip("=")
            )
            if f.get("redirect_uri") != uri or not hmac.compare_digest(ch, expected):
                deny()
        elif f.get("grant_type") == "refresh_token":
            cid = get(c, "refresh:" + s.digest(f.get("refresh_token", "")), True)
        else:
            deny()
        if (
            cid != f.get("client_id")
            or f.get("resource", base() + "/mcp") != base() + "/mcp"
        ):
            deny()
        a, r = token(), token()
        put(c, "access:" + s.digest(a), cid, 3600)
        put(c, "refresh:" + s.digest(r), cid, 86400 * 90)
    return JSONResponse(
        dict(
            access_token=a,
            token_type="Bearer",
            expires_in=3600,
            refresh_token=r,
            scope="vipa",
        ),
        headers={"Cache-Control": "no-store"},
    )


if __name__ == "__main__":
    import sys

    try:
        approve(sys.argv[1] if len(sys.argv) == 2 else input().strip())
    except HTTPException:
        raise SystemExit("Invalid or expired pairing code. Start a new connection.")
