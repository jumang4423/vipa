# Google Tasks on VIPA Cloud

The owner can request one Google Tasks change per phone message. The private
Apps Script checks for requests every minute and refreshes the task list
about every five minutes and after writes. VIPA sends the result in Japanese
when Google responds. Delivery can take longer than a minute.

## Connect or upgrade

1. Deploy the updated [Worker](MIGRATION.md). Open the owner's existing
   private Apps Script project, or create one in the account that owns the
   tasks. Keep it private and unpublished. Enable manifest editing and copy
   [appsscript.json](apps-script/appsscript.json) and [Code.gs](apps-script/Code.gs).
   Set the public Worker origin without a trailing slash. Keep existing Script
   Properties when upgrading.
2. Review the new permissions. The script needs **read and write access to
   Google Tasks**, HTTPS requests and trigger management. Google keeps the
   OAuth grant. VIPA receives task titles, dates and references. The separate
   read-only OAuth connection cannot process changes.
3. For an existing pairing, run `installTasks` and approve the new permissions.
   For a new pairing, first run `./vipa cloud tasks-open` from the repository
   root. Run `installTasks`, approve permissions and enter the code from that
   execution at the hidden `./vipa cloud tasks-approve` prompt within ten
   minutes. Run `installTasks` again.
4. Confirm there is one trigger running every minute and the previous
   five-minute trigger is gone.
   Check `taskWrites=True` and a recent `tasksSynced` with `./vipa cloud status`. In VIPA Cloud, refresh
   plugin tools and verify `vipa_task` appears. In the saved VIPA inbox,
   replace the read-only Google Tasks rule and add this exception to the
   final reply rule.

```text
For an explicit Google Tasks change from the paired phone, follow the Google Tasks section of VIPA criteria. Read vipa_routine with include_tasks=true. Use vipa_task once with the event request_id and policy_receipt, or read vipa_criteria first if the receipt is missing. After acceptance, stop without vipa_reply or vipa_record. VIPA handles deletion confirmation and sends the result.
```

## Use from the phone

New tasks go to the default list. Assigned tasks and tasks with subtasks
are read-only in VIPA. Use Google Tasks directly for those changes.

| Example | Result |
| --- | --- |
| 明日のタスクに「封筒を買う」を追加して | Schedule the task for tomorrow. |
| 「封筒を買う」の期限を金曜までにして | Set a separate deadline. |
| 「封筒を買う」のタスクを完了にして | Mark the matching task complete. |
| 「封筒を買う」のタスクを削除して | Ask for confirmation on this phone. |

For deletion, check the title and reply **はい、削除して** as the next phone
message within five minutes. Reply **いいえ** to cancel or let the prompt expire.
Up to five tasks completed through VIPA in the past 24 hours are also
eligible for deletion.

Each change is claimed once. The script checks the current Google list, then
asks VIPA to confirm that the request is still open just before writing.
Clearing a conversation cannot undo a write already sent to Google.

[Scheduled days and deadlines](https://developers.google.com/workspace/tasks/reference/rest/v1/tasks)
are separate, date-only fields. Google does not allow a deadline on a
recurring task. Dates use Japan time. For a timed alert, request a VIPA reminder separately.
Ambiguous matches and times require clarification. If the result is unclear,
check Google Tasks before trying again.
