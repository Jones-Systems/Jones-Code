const minute = 60 * 1000;
const months = "JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC".split(" ");
const weekdays = "SUN MON TUE WED THU FRI SAT".split(" ");

export function workflowSchedules(yaml) {
  const lines = yaml.split(/\r?\n/).filter((line) => !/^\s*(?:#.*)?$/.test(line));
  const on = lines.findIndex((line) => /^(?:on|"on"|'on')\s*:/.test(line));
  if (on === -1) return [];
  const trigger = lines[on]
    .replace(/^[^:]+:\s*/, "")
    .split("#")[0]
    .trim();
  if (trigger) {
    if (/\bschedule\b/.test(trigger) || /^[&*{]/.test(trigger)) {
      throw new Error("Unsupported workflow trigger syntax");
    }
    return [];
  }

  const end = lines.findIndex((line, index) => index > on && /^\S/.test(line));
  const block = lines.slice(on + 1, end === -1 ? undefined : end);
  const indent = Math.min(...block.map((line) => line.search(/\S/)));
  const schedule = block.findIndex(
    (line) =>
      line.search(/\S/) === indent && /^\s*(?:schedule|"schedule"|'schedule')\s*:/.test(line),
  );
  if (schedule === -1) {
    if (block.some((line) => /^\s*<<\s*:/.test(line))) {
      throw new Error("Unsupported workflow trigger merge");
    }
    return [];
  }
  if (!/:\s*(?:#.*)?$/.test(block[schedule])) throw new Error("Unsupported schedule syntax");
  const rules = [];
  for (const line of block.slice(schedule + 1)) {
    if (line.search(/\S/) <= indent && !/^\s*-\s/.test(line)) break;
    const match = /^\s*(-\s+)?(cron|timezone):\s*(?:"([^"]*)"|'([^']*)'|([^#]+?))\s*(?:#.*)?$/.exec(
      line,
    );
    if (!match || Boolean(match[1]) !== (match[2] === "cron") || (!match[1] && !rules.length)) {
      throw new Error("Unsupported schedule entry");
    }
    const value = match[3] ?? match[4] ?? match[5];
    if (match[1]) rules.push({ cron: value, timezone: "UTC" });
    else rules.at(-1).timezone = value;
  }
  if (!rules.length) throw new Error("Missing schedule entries");
  return rules;
}

function cronField(source, min, max, names = []) {
  const readValue = (value) => {
    const named = names.indexOf(value?.toUpperCase());
    return named >= 0 ? named + min : /^\d+$/.test(value) ? Number(value) : NaN;
  };
  const values = new Set();
  for (const part of source.split(",")) {
    const [range, stepText, extra] = part.split("/");
    const step = stepText === undefined ? 1 : Number(stepText);
    const [low, high, invalid] = range.split("-");
    const first = low === "*" ? min : readValue(low);
    const last = high === undefined ? (low === "*" || stepText ? max : first) : readValue(high);
    if (
      extra !== undefined ||
      invalid !== undefined ||
      !Number.isInteger(step) ||
      step < 1 ||
      !(first >= min && last <= max && first <= last) ||
      (low === "*" && high !== undefined)
    ) {
      throw new Error(`Unsupported cron field: ${source}`);
    }
    for (let value = first; value <= last; value += step) values.add(value);
  }
  return values;
}

function compileCron(cron) {
  const fields = cron.trim().split(/\s+/);
  if (fields.length !== 5) throw new Error("Expected five cron fields");
  const [mins, hours, days, month, week] = fields;
  const minutes = cronField(mins, 0, 59);
  const hoursOfDay = cronField(hours, 0, 23);
  const daysOfMonth = cronField(days, 1, 31);
  const monthsOfYear = cronField(month, 1, 12, months);
  const daysOfWeek = cronField(week, 0, 7, weekdays);
  if (daysOfWeek.delete(7)) daysOfWeek.add(0);
  return (date) => {
    const dayMatch = daysOfMonth.has(date.getUTCDate());
    const weekMatch = daysOfWeek.has(date.getUTCDay());
    // POSIX cron accepts either when both day fields constrain the date.
    const dayAllowed =
      days.startsWith("*") || week.startsWith("*") ? dayMatch && weekMatch : dayMatch || weekMatch;
    return (
      minutes.has(date.getUTCMinutes()) &&
      hoursOfDay.has(date.getUTCHours()) &&
      monthsOfYear.has(date.getUTCMonth() + 1) &&
      dayAllowed
    );
  };
}

export function expectedSchedule(rules, since, now) {
  const times = new Set();
  const first = Math.ceil(since / minute) * minute;
  for (const { cron, timezone } of rules) {
    const matches = compileCron(cron);
    const format = new Intl.DateTimeFormat("en-GB", {
      timeZone: timezone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
    });
    const localMinute = (time) => {
      if (timezone === "UTC") return time;
      const parts = Object.fromEntries(
        format.formatToParts(time).map(({ type, value }) => [type, Number(value)]),
      );
      return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
    };
    let previous = localMinute(first - minute);
    const matchedLocalMinutes = new Set();
    for (let time = first; time <= now; time += minute) {
      const local = localMinute(time);
      // GitHub advances cron times in the spring-forward gap to the first valid minute.
      for (
        let candidate = Math.min(local, previous + minute);
        candidate <= local;
        candidate += minute
      ) {
        if (matches(new Date(candidate)) && !matchedLocalMinutes.has(candidate)) {
          matchedLocalMinutes.add(candidate);
          times.add(time);
        }
      }
      previous = local;
    }
  }
  return [...times].sort((a, b) => a - b);
}
