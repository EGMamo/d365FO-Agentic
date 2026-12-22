/** The longest text the run keeps from the model or a page, per kind of field. Longer text is cut. */
export const LIMITS = { dataKey: 60, dataValue: 500, observed: 2000, error: 2000, summary: 1000, blockNote: 300 };
/** The most values one case can record. */
export const MAX_DATA_KEYS = 20;

/** Removes configured secrets from a text and cuts it to `max` characters. */
export type Clean = (text: string, max: number) => string;
