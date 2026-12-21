export function emptyInnings() {
  return { runs: 0, wickets: 0, legalBalls: 0 };
}

export function applyDelivery(state, delivery) {
  const { runs, extras = 0, wicket = false, legal = true } = delivery;
  if (!Number.isInteger(runs) || runs < 0 || !Number.isInteger(extras) || extras < 0) {
    throw new RangeError('Runs and extras must be nonnegative integers');
  }
  if (typeof wicket !== 'boolean' || typeof legal !== 'boolean') {
    throw new TypeError('Wicket and legal must be booleans');
  }
  if (state.wickets >= 10 || state.legalBalls >= 120) {
    throw new RangeError('T20 innings has ended');
  }
  return {
    runs: state.runs + runs + extras,
    wickets: state.wickets + Number(wicket),
    legalBalls: state.legalBalls + Number(legal)
  };
}

export function scoreDisplay(state) {
  return {
    ...state,
    overs: `${Math.floor(state.legalBalls / 6)}.${state.legalBalls % 6}`,
    runRate: state.legalBalls ? Number((state.runs * 6 / state.legalBalls).toFixed(2)) : 0
  };
}

export function predictionPoints(predicted, actualRuns) {
  const buckets = ['0-5', '6-10', '11+'];
  const index = buckets.indexOf(predicted);
  if (index < 0 || !Number.isInteger(actualRuns) || actualRuns < 0) {
    throw new RangeError('Invalid prediction or runs');
  }
  const actual = actualRuns <= 5 ? 0 : actualRuns <= 10 ? 1 : 2;
  const distance = Math.abs(index - actual);
  return distance === 0 ? 10 : distance === 1 ? 3 : 0;
}
