// 本人のPlaywright拡張機能で実行し、照合したアカウントだけを読む。
async page => {
  const tab = await page.context().newPage();
  try {
    await tab.goto("https://tasks.google.com/tasks/", {waitUntil:"domcontentloaded",timeout:15000});
    await tab.waitForFunction(() => document.body.innerText.includes("Tasks loaded") &&
      document.querySelector('[aria-label*="Google Account"]'), null, {timeout:16000});
    // 読み込み完了の表示よりもタスク行の描画が遅れるため、少し待つ。
    await tab.waitForTimeout(2500);
    return await tab.evaluate(owner => {
      if (location.origin !== "https://tasks.google.com" ||
          !document.querySelector('[aria-label*="Google Account"]').ariaLabel.toLowerCase().includes("("+owner.toLowerCase()+")"))
        throw Error("アカウントが一致しません。");
      const rows = [];
      const prefix = "Mark completed: ";
      for (const button of document.querySelectorAll('[aria-label^="Mark completed: "]')) {
        const row = button.closest("[data-task-id]");
        const title = button.ariaLabel.slice(prefix.length);
        if (!row || !row.ariaLabel || !row.ariaLabel.startsWith(title)) throw Error("タスクの形式が不正です。");
        const suffix = row.ariaLabel.slice(title.length);
        if (/\bcompleted (today|yesterday|on |at )/i.test(suffix) || button.getAttribute("aria-checked")==="true") continue;
        if (!row.getClientRects().length) continue;
        const due = suffix.match(/ with date (.+)$/);
        rows.push({title:title.slice(0,350), due:due ? due[1].slice(0,80) : null});
      }
      return rows;
    }, __OWNER__);
  } finally {
    await tab.close();
  }
}
