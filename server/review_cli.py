"""Arguments shared by the Mac and Cloud owner commands."""

import re

CHECKS = {
    "morning": "07:00",
    "meal_check": "14:00",
    "nutrition": "18:00",
    "evening": "19:00",
}


def add_options(parser):
    switch = parser.add_mutually_exclusive_group()
    switch.add_argument("--enable", action="store_true")
    switch.add_argument("--disable", action="store_true")
    links = parser.add_mutually_exclusive_group()
    links.add_argument(
        "--link", nargs=4, metavar=("MORNING", "MEALS", "DINNER", "EVENING")
    )
    links.add_argument(
        "--link-check",
        nargs=2,
        action="append",
        metavar=("REASON", "ID"),
        help="Link one check. Repeat as needed for " + ", ".join(CHECKS),
    )


def linked_ids(args, existing):
    if args.link:
        ids = dict(zip(CHECKS, args.link))
    else:
        changes = dict(args.link_check)
        if len(changes) != len(args.link_check):
            raise SystemExit("Specify each check at most once.")
        if changes.keys() - CHECKS.keys():
            raise SystemExit("Choose from " + ", ".join(CHECKS))
        ids = existing | changes
    if len(set(ids.values())) != len(ids) or not all(
        re.fullmatch(r"[a-zA-Z0-9_.:-]{1,100}", key) for key in ids.values()
    ):
        raise SystemExit("Use a distinct valid Scheduled ID for each check.")
    return ids
