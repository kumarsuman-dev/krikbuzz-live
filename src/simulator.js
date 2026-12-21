import { applyDelivery, emptyInnings, scoreDisplay } from './cricket.js';

const batters = ['Arjun Rao', 'Dev Mehta', 'Kabir Shah', 'Rohan Iyer', 'Vihaan Das', 'Aditya Sen', 'Nikhil Rao', 'Aman Gill', 'Ishaan Roy', 'Ravi Nair', 'Yash Patel'];
const bowlers = ['Sameer Khan', 'Neel Verma', 'Kabir Joshi', 'Rahul Bhat', 'Varun Menon'];

export function createMatch() {
  return {
    id: 'demo', seq: 0, innings: 1, score: emptyInnings(),
    striker: 0, nonStriker: 1, nextBatter: 2, batterRuns: {},
    completed: [], overRuns: 0
  };
}

export function generateBall(match, random = Math.random) {
  const state = structuredClone(match);
  const over = Math.floor(state.score.legalBalls / 6);
  const roll = random();
  const wide = roll < 0.035;
  const wicket = !wide && roll < 0.085;
  const runs = wide || wicket ? 0 : roll < 0.30 ? 0 : roll < 0.62 ? 1 : roll < 0.75 ? 2 : roll < 0.78 ? 3 : roll < 0.94 ? 4 : 6;
  const extras = wide ? 1 : 0;
  const ball = {
    matchId: state.id, seq: ++state.seq, innings: state.innings,
    over, legal: !wide, runs, extras, wicket,
    batter: batters[state.striker], bowler: bowlers[over % bowlers.length]
  };
  state.score = applyDelivery(state.score, ball);
  state.batterRuns[ball.batter] = (state.batterRuns[ball.batter] ?? 0) + runs;
  state.overRuns += runs + extras;
  if (wicket && state.nextBatter < batters.length) state.striker = state.nextBatter++;
  if (runs % 2) [state.striker, state.nonStriker] = [state.nonStriker, state.striker];
  const overFinished = !wide && state.score.legalBalls % 6 === 0;
  if (overFinished) {
    ball.completedOverRuns = state.overRuns;
    state.overRuns = 0;
    [state.striker, state.nonStriker] = [state.nonStriker, state.striker];
  }
  ball.score = scoreDisplay(state.score);
  if (state.score.wickets === 10 || state.score.legalBalls === 120) {
    state.completed.push({ innings: state.innings, ...state.score, batterRuns: state.batterRuns });
    ball.inningsEnded = true;
    state.innings = state.innings === 1 ? 2 : 1;
    state.score = emptyInnings();
    state.striker = 0;
    state.nonStriker = 1;
    state.nextBatter = 2;
    state.batterRuns = {};
    state.overRuns = 0;
    if (ball.innings === 2) {
      ball.matchEnded = true;
      state.completed = [];
    }
  }
  return { match: state, ball };
}
