/*
 * Host-time clock reading for the masthead and the standby screen (pure, no DOM; the host test suite loads it,
 * hence the `.js` import that the host's NodeNext resolution needs). ES5 style.
 */
import { pad2 } from './text.js';

var DAYS = ['일', '월', '화', '수', '목', '금', '토'];

export interface ClockParts {
  time: string;
  date: string;
}

/**
 * Format a clock reading. With `tzOffsetMin` (the Mac's offset, from the
 * `system` slice) the time matches the Mac regardless of the tablet's own
 * timezone setting; without it the tablet's local time is used.
 */
export function clockParts(ms: number, tzOffsetMin?: any): ClockParts {
  var useOffset = typeof tzOffsetMin === 'number' && isFinite(tzOffsetMin) && Math.abs(tzOffsetMin) <= 14 * 60;
  var d = new Date(useOffset ? ms + tzOffsetMin * 60000 : ms);
  var h = useOffset ? d.getUTCHours() : d.getHours();
  var m = useOffset ? d.getUTCMinutes() : d.getMinutes();
  var mo = useOffset ? d.getUTCMonth() : d.getMonth();
  var da = useOffset ? d.getUTCDate() : d.getDate();
  var wd = useOffset ? d.getUTCDay() : d.getDay();
  return { time: pad2(h) + ':' + pad2(m), date: mo + 1 + '월 ' + da + '일 ' + DAYS[wd] + '요일' };
}
