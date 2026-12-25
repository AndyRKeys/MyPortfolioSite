// An ILIKE pattern that finds q anywhere in the text. ILIKE treats \ as its
// escape character, so this makes %, _ and \ match themselves (#550, #551).
export const likePattern = (q) => `%${q.replace(/[\\%_]/g, '\\$&')}%`;
