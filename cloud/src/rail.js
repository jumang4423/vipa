// VIPA timetable replies and replays of the same formatted comparison. The source of truth is the
// planner's clock times, never the difference between two trip durations.
function railMinutes(value) {
  const match = value.match(/^(翌)?([01]?\d|2[0-3]):([0-5]\d)$/);
  return match ? (match[1] ? 1440 : 0) + 60 * Number(match[2]) + Number(match[3]) : NaN;
}

export function timetable(text) {
  const marked = text.startsWith('[[rail]]');
  // Dot can repeat a prior rendered answer verbatim, without its transport marker.
  const replay =
    /^\*\*[^\n]+円\*\*\n### [^\n]*(?:乗換|最安|最早)/.test(text) &&
    text.includes('\n---\n**') &&
    text.includes('\n前案比 **') &&
    text.includes(' **残');
  if (!marked && !replay) return text;
  const lines = (marked ? text.slice(8) : text).trim().split(/\r?\n/);
  const compare = lines.some((line) => line.trim() === '---');
  const output = [];
  const journeys = [];
  let walk;
  for (const line of lines) {
    const row = line.trim().replace(/( 徒歩着) \*\*残\d+分\*\*$/, '$1');
    if (
      /^前案比 \*\*[^*]+\*\*$/.test(row) &&
      journeys.length === 2 &&
      output.length === journeys[1].index + 1
    )
      continue;
    if (!row) continue;
    const header = row.match(/^\*\*(\S+)→(\S+)\s+(\d{1,3}(?:,\d{3})+|\d+)円\*\*$/);
    if (header) {
      const [, start, end, fare] = header;
      const arrival = railMinutes(end);
      if (arrival >= railMinutes(start))
        journeys.push({
          index: output.length,
          arrival,
          yen: Number(fare.replaceAll(',', '')),
        });
    }
    const departure = row.match(/^(\S+)\s+(.+?)\s+発$/);
    if (walk && departure && walk[2] === departure[2]) {
      const gap = railMinutes(departure[1]) - railMinutes(walk[1]);
      const warning = gap >= 0 && gap <= 5 ? ' **残' + gap + '分**' : '';
      // In comparisons, share one row for walking arrival and departure.
      const times = walk[1] + '着 ' + departure[1] + '発 ' + walk[2] + warning;
      if (
        compare &&
        gap >= 0 &&
        /^> 徒歩/.test(output.at(-2)) &&
        times.replaceAll('*', '').replace(/[^ -~]/g, 'xx').length <= 32
      ) {
        output[output.length - 1] = times;
        walk = null;
        continue;
      }
      output[output.length - 1] += warning;
    }
    walk = row.match(/^(\S+)\s+(.+?)\s+徒歩着$/);
    output.push(row);
  }
  const [a, b] = journeys;
  const separator = output.indexOf('---');
  if (
    journeys.length === 2 &&
    a.index === 0 &&
    b.index === separator + 1 &&
    separator === output.lastIndexOf('---')
  ) {
    const cost = b.yen - a.yen;
    const time = b.arrival - a.arrival;
    const price = cost ? Math.abs(cost).toLocaleString('ja-JP') + '円' + (cost > 0 ? '高' : '安') : '同額';
    const delta = time ? Math.abs(time) + '分' + (time > 0 ? '遅着' : '早着') : '同着';
    // VIPA opens the bottom of a message. Put both choices together there
    // when a detailed comparison won't fit on screen.
    const difference = '前案比 **' + price + '・' + delta + '**';
    // A repeated route title costs a whole line on the KYF39.
    const firstTitle = output[1]?.match(/^### (?:\d+\/\d+ )?(?:最安|最早着|最早|最速) (.+→.+)$/);
    const nextTitle = output[b.index + 1]?.match(/^### (最安|最早着|最早|最速) (.+→.+)$/);
    if (firstTitle && nextTitle && firstTitle[1] === nextTitle[2] && output.length <= 15) {
      output[b.index] += ' ' + nextTitle[1];
      output[b.index + 1] = difference;
    } else if (output.length > 13) {
      const first = output[0],
        second = output[b.index];
      const label = (index) => output[index + 1]?.match(/^### .*?(最安|最早着|最早|最速)/)?.[1];
      output.push(
        '---',
        (label(0) || '案1') + ' ' + first,
        (label(b.index) || '案2') + ' ' + second,
        difference,
      );
    } else {
      output.splice(b.index + 1, 0, difference);
    }
  }
  if (!output.length) throw new Error('Empty timetable');
  return output.join('\n');
}
