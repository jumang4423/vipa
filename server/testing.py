"""Common inputs and assertions for the demo installation."""

import actions as a
import store as s


headers = {"authorization": "Bearer owner", "x-request-id": "abcdef1234567890"}
meal = dict(kind="meal", text="vegetables", kcal=330, p=6, ts="12:30")


def apply(k, **kwargs):
    with s.db(True) as c:
        return a.apply(c, k, a.Action(**kwargs))


def read():
    with s.db() as c:
        return s.diary(c, s.day())


def sync_get(client, revision="", since=0):
    result = client.get(
        "/api/wait", params=dict(plan=revision, since=since), headers=headers
    )
    assert result.status_code == 200
    return result.json()
