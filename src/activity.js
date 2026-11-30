const now = () => new Date().toISOString();

/** Stamps the review's latest activity, which orders the inbox. */
export const touch = (review) => { review.lastActivityAt = now(); };

/** Bumps the review-wide change counter; every human, agent or system mutation takes a fresh seq and is activity. */
export const bump = (review) => {
  touch(review);
  return ++review.seq;
};
