import test from 'node:test';
import assert from 'node:assert/strict';
import { answerMatchQuestion, createMatchAnswerService } from '../src/matchqa.js';

const liveMatch = {
  status: 'live',
  innings: [
    { number: 1, team: 'North', runs: 168, wickets: 4, overs: '20.0', runRate: 8.4 },
    { number: 2, team: 'South', runs: 73, wickets: 2, overs: '8.2' }
  ],
  batting: [
    { innings: 1, player: 'Asha Patel', runs: 61, balls: 42, fours: 7, sixes: 1 },
    { innings: 2, player: 'Asha Patel', runs: 14, balls: 9, fours: 2, sixes: 0 },
    { innings: 2, player: 'Mina Rao', runs: 32, balls: 21, fours: 4, sixes: 1 }
  ],
  bowling: [
    { innings: 2, player: 'Ravi Singh', overs: '3.0', runs: 19, wickets: 2 },
    { innings: 1, player: 'Ravi Singh', overs: '4.0', runs: 28, wickets: 1 }
  ],
  balls: [
    { seq: 21, innings: 2, over: '8.1', batter: 'Mina Rao', bowler: 'Ravi Singh', totalRuns: 1, batterRuns: 1, legal: true, wicket: false },
    { seq: 22, innings: 2, over: '8.2', batter: 'Mina Rao', bowler: 'Ravi Singh', totalRuns: 6, batterRuns: 6, legal: true, wicket: false }
  ]
};

test('deterministic Ask Match answers common scorecard and run-rate questions', () => {
  assert.match(answerMatchQuestion(liveMatch, 'What is the current score?').answer, /North 168\/4.*South 73\/2/);
  assert.match(answerMatchQuestion(liveMatch, 'What is the current run rate?').answer, /8\.76 runs per over/);
  assert.match(answerMatchQuestion(liveMatch, 'How many overs have been completed?').answer, /8 complete overs and 2 legal balls/);
  assert.match(answerMatchQuestion(liveMatch, 'How many wickets have fallen?').answer, /2 wickets/);
  assert.match(answerMatchQuestion(liveMatch, 'Who is the top scorer?').answer, /Asha Patel scored 61/);
  assert.match(answerMatchQuestion(liveMatch, 'Who is the top bowler?').answer, /Ravi Singh.*2 wickets/);
});

test('deterministic Ask Match answers player batting and bowling statistics from matching innings rows', () => {
  assert.match(answerMatchQuestion(liveMatch, 'How many runs did Asha Patel score?').answer, /Asha Patel scored 75 runs across the recorded scorecard/);
  assert.match(answerMatchQuestion(liveMatch, 'How many fours did Mina Rao hit?').answer, /Mina Rao hit 4 fours/);
  assert.match(answerMatchQuestion(liveMatch, "What is Asha Patel's strike rate?").answer, /recorded strike rate of 147\.06/);
  assert.match(answerMatchQuestion(liveMatch, 'How many wickets did Ravi Singh take in innings 2?').answer, /Ravi Singh took 2 wickets/);
  assert.match(answerMatchQuestion(liveMatch, 'How many runs did Ravi Singh concede in innings 2?').answer, /Ravi Singh conceded 19 runs/);
  assert.match(answerMatchQuestion(liveMatch, 'What is Ravi Singh bowling economy in innings 2?').answer, /economy of 6\.33 runs per over/);
});

test('deterministic Ask Match uses latest recorded deliveries and current over data', () => {
  assert.match(answerMatchQuestion(liveMatch, 'What happened in the last delivery?').answer, /over 8\.2 added 6 runs/);
  assert.match(answerMatchQuestion(liveMatch, 'Who bowled the last ball?').answer, /Ravi Singh bowled/);
  assert.match(answerMatchQuestion(liveMatch, 'Did a wicket fall on the last delivery?').answer, /No wicket was recorded/);
  assert.match(answerMatchQuestion(liveMatch, 'How many runs in the current over?').answer, /7 runs from 2 recorded deliveries and 2 legal balls/);
});

test('provider S1 innings labels retain scorecard, run-rate and delivery answers', () => {
  const providerMatch = {
    innings: [{ number: 'S1', team: 'North', runs: 72, wickets: 1, overs: '8.0' }],
    batting: [{ innings: 'S1', player: 'Asha Patel', runs: 38, balls: 24, fours: 4, sixes: 1 }],
    bowling: [{ innings: 'S1', player: 'Ravi Singh', overs: '2.0', runs: 18, wickets: 1 }],
    balls: [{ id: '99', innings: 'S1', over: '7.6', batter: 'Asha Patel', bowler: 'Ravi Singh',
      totalRuns: 4, batterRuns: 4, legal: true, wicket: false }]
  };
  assert.match(answerMatchQuestion(providerMatch, 'What is the scorecard?').answer, /North 72\/1/);
  assert.match(answerMatchQuestion(providerMatch, 'What is the current run rate?').answer, /9 runs per over/);
  assert.match(answerMatchQuestion(providerMatch, 'What happened in the last delivery?').answer, /over 7\.6 added 4 runs/);
  assert.match(answerMatchQuestion(providerMatch, 'How many runs in the current over?').answer, /4 runs from 1 recorded delivery/);
});

test('player aggregate and explicit innings questions work while opponent and period scopes are refused', () => {
  assert.match(answerMatchQuestion(liveMatch, 'How many runs did Asha Patel score in the match?').answer, /75 runs across the recorded scorecard/);
  assert.match(answerMatchQuestion(liveMatch, 'How many runs did Asha Patel score in innings 2?').answer, /14 runs in the recorded innings/);
  assert.match(answerMatchQuestion(liveMatch, 'How many runs did Asha Patel score against South?').answer, /cannot answer/);
  assert.match(answerMatchQuestion(liveMatch, 'How many runs did Asha Patel score during the powerplay?').answer, /cannot answer/);
  assert.match(answerMatchQuestion(liveMatch, 'How many runs did Asha Patel score across the first innings?').answer, /cannot answer/);
  assert.match(answerMatchQuestion(liveMatch, 'How many runs and fours did Asha Patel score?').answer, /cannot answer/);
});

test('deterministic Ask Match refuses unsupported questions and incomplete facts', () => {
  const unknown = answerMatchQuestion(liveMatch, 'What was the weather at the ground?').answer;
  assert.match(unknown, /cannot answer/);
  assert.match(answerMatchQuestion({ status: 'upcoming', innings: [], batting: [], bowling: [], balls: [] }, 'What is the current score?').answer, /cannot answer/);
  assert.match(answerMatchQuestion({ innings: [{ number: 1, runs: 20, wickets: 0 }] }, 'What is the current run rate?').answer, /cannot answer/);
  const incomplete = { ...liveMatch, batting: [{ innings: 2, player: 'Mina Rao', runs: 32, balls: null, fours: null, sixes: null }] };
  assert.match(answerMatchQuestion(incomplete, 'How many fours did Mina Rao hit?').answer, /cannot answer/);
  assert.match(answerMatchQuestion({ ...liveMatch, balls: [{ innings: 2, over: '8.2' }] }, 'What happened in the last delivery?').answer, /cannot answer/);
  assert.match(answerMatchQuestion(liveMatch, 'What is the required run rate?').answer, /cannot answer/);
});

test('Ask Match answers supported questions without an API key or provider request', async () => {
  let calls = 0;
  const service = createMatchAnswerService({ apiKey: '', fetcher: async () => { calls++; throw new Error('must not call provider'); } });
  const result = await service.answer(liveMatch, 'What is the current run rate?');
  assert.match(result.answer, /8\.76 runs per over/);
  assert.equal(calls, 0);
});

test('deterministic Ask Match handles a completed match using recorded innings only', () => {
  const completed = { ...liveMatch, status: 'completed' };
  assert.match(answerMatchQuestion(completed, 'What is the scorecard?').answer, /North 168\/4.*South 73\/2/);
  assert.match(answerMatchQuestion(completed, 'Who won the match?').answer, /cannot answer/);
});
