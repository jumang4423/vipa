"""Shared MCP definitions for the Mac service and the Worker build."""

import json

import checkins
import sync
import tool_models as models

READ_ONLY = {
    models.Day,
    models.Routine,
    models.Range,
    models.Criteria,
    checkins.Schedule,
    checkins.Review,
}
DESTRUCTIVE = {models.Change, models.ChatRecord, checkins.SetReview, sync.Snapshot}


def schema(model):
    root = model.model_json_schema()
    defs = root.pop("$defs", {})

    def expand(x):
        if isinstance(x, list):
            return [expand(v) for v in x]
        if not isinstance(x, dict):
            return x
        if "$ref" in x:
            return expand(defs[x["$ref"].split("/")[-1]])
        return {k: expand(v) for k, v in x.items() if k not in ("title", "default")}

    return expand(root)


def list_tools():
    return {
        "tools": [
            {
                "name": name,
                "description": description,
                "inputSchema": schema(model),
                "annotations": {
                    "readOnlyHint": model in READ_ONLY,
                    "destructiveHint": model in DESTRUCTIVE,
                    "openWorldHint": False,
                },
            }
            for name, (model, description) in models.TOOLS.items()
        ]
    }


if __name__ == "__main__":
    print(json.dumps(list_tools(), ensure_ascii=False, sort_keys=True))
