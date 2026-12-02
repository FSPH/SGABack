/**
 * Utilities for date manipulation in the SGA system.
 */

/**
 * Returns a Date object representing the start of the current day (00:00:00.000).
 * By default, handles the 3-hour offset for Brazilian time if needed, 
 * but provides a standard start of day.
 */
export function getStartOfToday(): Date {
  const date = new Date();
  date.setHours(0, 0, 0, 0);
  return date;
}

/**
 * Standardizes the 3-hour offset logic used in stats.
 */
export function getBusinessDayStart(): Date {
  const now = new Date();
  const startDate = new Date(now);
  startDate.setUTCHours(3, 0, 0, 0);
  if (now.getUTCHours() < 3) startDate.setUTCDate(startDate.getUTCDate() - 1);
  return startDate;
}
