import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTemplateGame } from './helpers.js';
import {
  PolygonType, POLYGON_TYPE_NAMES, createPolygon, clonePolygon,
  appendPolygonPoint, deletePolygonPoint, setPolygonPoint, insertPolygonPoint,
  determineWindingOrder, fixupPolygon, calcTotalAngle, isValidPolygon,
  pointInPolygon, canBeInPolygons, segmentDistanceToPoint, hitTestPolygonPoint, hitTestPolygonEdge,
  parsePolygons, generatePolygons, getPolygonFileName, getPolygonFilePath, getDefaultPolygonName, getAddPolygonsCall,
  loadPolygons, savePolygons, detectPolygonSyntax, getGameScriptSyntax,
} from '../src/lib/resources/polygon.js';

const pts = (...flat) => {
  const out = [];
  for (let i = 0; i < flat.length; i += 2) out.push({ x: flat[i], y: flat[i + 1] });
  return out;
};

test('the template game\'s polygon file parses and regenerates byte for byte', () => {
  const game = loadTemplateGame('sci11');
  const text = game.readTextFile('poly/110.shp');
  assert.ok(text, 'poly/110.shp exists');
  const polygons = parsePolygons(text);
  assert.deepEqual(polygons, [{ type: PolygonType.ContainedAccess, name: '', points: pts(319, 189, 319, 50, 0, 50, 0, 189) }]);
  assert.deepEqual(loadPolygons(game, 110), polygons);
  assert.equal(generatePolygons(polygons, 110), text);
  assert.equal(detectPolygonSyntax(text), 'studio');
  assert.equal(getGameScriptSyntax(game), 'studio');
  assert.deepEqual(loadPolygons(game, 999), []);
});

test('names and paths', () => {
  assert.equal(getPolygonFileName(110), '110.shp');
  assert.equal(getPolygonFilePath(7), 'poly/7.shp');
  assert.equal(getDefaultPolygonName(110), 'P_Default110');
  assert.equal(getAddPolygonsCall(110), 'AddPolygonsToRoom(@P_Default110)');
  assert.equal(getAddPolygonsCall(110, 'sci'), '(AddPolygonsToRoom @P_Default110)');
  assert.deepEqual([...POLYGON_TYPE_NAMES], ['PTotalAccess', 'PNearestAccess', 'PBarredAccess', 'PContainedAccess']);
  assert.equal(createPolygon().type, PolygonType.BarredAccess);
});

test('generate and parse: default and named polygons, both syntaxes', () => {
  const polygons = [
    createPolygon(PolygonType.ContainedAccess, pts(0, 189, 0, 50, 319, 50, 319, 189)),
    createPolygon(PolygonType.BarredAccess, pts(100, 100, 150, 100, 150, 140), 'P_Table'),
    createPolygon(PolygonType.NearestAccess, pts(10, 60, 40, 60, 40, 90, 10, 90)),
    createPolygon(PolygonType.TotalAccess, pts(200, 150, 260, 150, 230, 180), 'P_Rug'),
  ];
  const studio = generatePolygons(polygons, 42);
  assert.equal(studio, [
    '// 42.shp -- Produced by SCI Companion',
    '// This file should only be edited with the SCI Companion polygon editor',
    '',
    '(local',
    '    P_Default42[21] = (2 PContainedAccess 4 0 189 0 50 319 50 319 189 PNearestAccess 4 10 60 40 60 40 90 10 90 )',
    '    P_Table[9] = (1 PBarredAccess 3 100 100 150 100 150 140 )',
    '    P_Rug[9] = (1 PTotalAccess 3 200 150 260 150 230 180 )',
    '',
    ')',
    '',
  ].join('\n'));
  const sci = generatePolygons(polygons, 42, { syntax: 'sci' });
  assert.equal(sci, [
    ';;; Sierra Script 1.0 - (do not remove this comment)',
    ';;; 42.shp -- Produced by SCI Companion',
    ';;; This file should only be edited with the SCI Companion polygon editor',
    '(local',
    '\t[P_Default42 21] = [2 PContainedAccess 4 0 189 0 50 319 50 319 189 PNearestAccess 4 10 60 40 60 40 90 10 90]',
    '\t[P_Table 9] = [1 PBarredAccess 3 100 100 150 100 150 140]',
    '\t[P_Rug 9] = [1 PTotalAccess 3 200 150 260 150 230 180]',
    ')',
    '',
  ].join('\n'));
  assert.equal(detectPolygonSyntax(sci), 'sci');
  // Reading puts the default polygons first (they share one variable), then the named ones.
  const expected = [polygons[0], polygons[2], polygons[1], polygons[3]];
  assert.deepEqual(parsePolygons(studio), expected);
  assert.deepEqual(parsePolygons(sci), expected);
  // ... and that order is stable.
  assert.equal(generatePolygons(parsePolygons(studio), 42), studio);
  assert.equal(generatePolygons(parsePolygons(sci), 42, { syntax: 'sci' }), sci);
});

test('no polygons at all', () => {
  const studio = generatePolygons([], 5);
  assert.match(studio, /P_Default5 = 0\n/);
  assert.deepEqual(parsePolygons(studio), []);
  const sci = generatePolygons([], 5, { syntax: 'sci' });
  assert.match(sci, /\tP_Default5 = 0\n/);
  assert.deepEqual(parsePolygons(sci), []);
  assert.deepEqual(parsePolygons(''), []);
  assert.deepEqual(parsePolygons('// nothing here\n(define FOO 1)\n'), []);
});

test('parsing is forgiving', () => {
  const text = `
    /* a block comment (local nope) */
    ; an SCI comment
    (local
      // hex, negative numbers, odd spacing and line breaks
      P_Default7[13]=( 1  PBarredAccess 4
          $10 -5   20 , 30
          40 50  60 70 )
      someOtherVar = 5
      [P_Named 9] = [1 PTotalAccess 3 1 2 3 4 5 6]
      P_Broken[4] = (1 PNoSuchType 1 2)
      P_Short[9] = (1 PBarredAccess 3 1 2 3)
    )
    (local
      P_Second[9] = (1 PNearestAccess 3 9 8 7 6 5 4)
    )`;
  assert.deepEqual(parsePolygons(text), [
    { type: PolygonType.BarredAccess, name: '', points: pts(16, -5, 20, 30, 40, 50, 60, 70) },
    { type: PolygonType.TotalAccess, name: 'P_Named', points: pts(1, 2, 3, 4, 5, 6) },
    { type: PolygonType.BarredAccess, name: 'P_Short', points: pts(1, 2) },
    { type: PolygonType.NearestAccess, name: 'P_Second', points: pts(9, 8, 7, 6, 5, 4) },
  ]);
  // "P_Default" on its own is not the default variable (the pic number is part of the name).
  assert.equal(parsePolygons('(local P_Default[9] = (1 PBarredAccess 3 1 2 3 4 5 6))')[0].name, 'P_Default');
  // A truncated file doesn't throw.
  assert.deepEqual(parsePolygons('(local P_Default7[13] = (1 PBarredAccess 4 1 2 3'), [{ type: 2, name: '', points: pts(1, 2) }]);
});

test('point editing returns new polygons', () => {
  const poly = createPolygon(PolygonType.BarredAccess, pts(0, 0, 10, 0, 10, 10));
  const appended = appendPolygonPoint(poly, { x: 0, y: 10 });
  assert.deepEqual(appended.points, pts(0, 0, 10, 0, 10, 10, 0, 10));
  assert.equal(poly.points.length, 3);
  assert.deepEqual(deletePolygonPoint(appended, 1).points, pts(0, 0, 10, 10, 0, 10));
  assert.deepEqual(deletePolygonPoint(appended, 9).points, appended.points);
  assert.deepEqual(setPolygonPoint(poly, 2, { x: 5, y: 7 }).points, pts(0, 0, 10, 0, 5, 7));
  assert.deepEqual(insertPolygonPoint(poly, 0, { x: 5, y: -2 }).points, pts(0, 0, 5, -2, 10, 0, 10, 10));
  assert.deepEqual(insertPolygonPoint(poly, 2, { x: 5, y: 5 }).points, pts(0, 0, 10, 0, 10, 10, 5, 5));
  const copy = clonePolygon(poly);
  copy.points[0].x = 99;
  assert.equal(poly.points[0].x, 0);
  assert.ok(isValidPolygon(poly));
  assert.ok(!isValidPolygon(createPolygon(PolygonType.BarredAccess, pts(0, 0, 1, 1))));
});

test('winding order is fixed up per polygon type', () => {
  // On screen (y down) this square is drawn clockwise.
  const clockwise = pts(0, 0, 10, 0, 10, 10, 0, 10);
  const counter = [...clockwise].reverse();
  assert.equal(determineWindingOrder(clockwise), 'cw');
  assert.equal(determineWindingOrder(counter), 'ccw');
  // Barred / total / nearest access polygons must be clockwise, contained access ones counter-clockwise.
  assert.deepEqual(fixupPolygon(createPolygon(PolygonType.BarredAccess, clockwise)).points, clockwise);
  assert.deepEqual(fixupPolygon(createPolygon(PolygonType.BarredAccess, counter)).points, clockwise);
  assert.deepEqual(fixupPolygon(createPolygon(PolygonType.ContainedAccess, clockwise)).points, counter);
  assert.deepEqual(fixupPolygon(createPolygon(PolygonType.ContainedAccess, counter)).points, counter);
  // The template's room boundary (contained access) is already the right way round.
  const game = loadTemplateGame('sci11');
  const [room] = loadPolygons(game, 110);
  assert.deepEqual(fixupPolygon(room), room);
  // The original's angle sum (which it computes but, by its own admission, can't rely on).
  assert.equal(Math.abs(calcTotalAngle(clockwise)) % 90, 0);
});

test('hit testing', () => {
  const square = pts(10, 10, 50, 10, 50, 50, 10, 50);
  assert.ok(pointInPolygon(square, 30, 30));
  assert.ok(!pointInPolygon(square, 5, 30));
  assert.ok(!pointInPolygon(square, 30, 60));
  const concave = pts(0, 0, 40, 0, 40, 40, 20, 10, 0, 40);
  assert.ok(pointInPolygon(concave, 5, 20));
  assert.ok(!pointInPolygon(concave, 20, 30));

  const room = createPolygon(PolygonType.ContainedAccess, pts(0, 50, 319, 50, 319, 189, 0, 189));
  const table = createPolygon(PolygonType.BarredAccess, square.map((p) => ({ x: p.x + 100, y: p.y + 100 })));
  assert.ok(canBeInPolygons([room, table], 20, 100));
  assert.ok(!canBeInPolygons([room, table], 20, 20), 'outside the contained-access polygon');
  assert.ok(!canBeInPolygons([room, table], 130, 130), 'inside the barred polygon');
  assert.ok(canBeInPolygons([], 1, 1));

  assert.equal(segmentDistanceToPoint({ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 5, y: 3 }), 3);
  assert.equal(segmentDistanceToPoint({ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 14, y: 3 }), 5);
  assert.equal(segmentDistanceToPoint({ x: 0, y: 0 }, { x: 0, y: 0 }, { x: 3, y: 4 }), 5);

  const poly = createPolygon(PolygonType.BarredAccess, square);
  assert.equal(hitTestPolygonPoint(poly, 12, 8), 0);
  assert.equal(hitTestPolygonPoint(poly, 53, 52), 2);
  assert.equal(hitTestPolygonPoint(poly, 30, 30), -1);
  assert.equal(hitTestPolygonPoint(poly, 15, 10), -1);
  assert.equal(hitTestPolygonPoint(poly, 15, 10, 5), 0);
  assert.equal(hitTestPolygonEdge(poly, 30, 12), 0);
  assert.equal(hitTestPolygonEdge(poly, 52, 30), 1);
  assert.equal(hitTestPolygonEdge(poly, 8, 30), 3, 'the closing edge');
  assert.equal(hitTestPolygonEdge(poly, 30, 30), -1);
  // Splitting the edge that was hit.
  const split = insertPolygonPoint(poly, hitTestPolygonEdge(poly, 30, 12), { x: 30, y: 12 });
  assert.deepEqual(split.points, pts(10, 10, 30, 12, 50, 10, 50, 50, 10, 50));
});

test('saving polygons into a game', () => {
  const game = loadTemplateGame('sci11');
  const polygons = [...loadPolygons(game, 110), createPolygon(PolygonType.BarredAccess, pts(100, 100, 150, 100, 150, 140), 'P_Table')];
  const path = savePolygons(game, 110, polygons);
  assert.equal(path.toLowerCase(), 'poly/110.shp');
  assert.deepEqual(loadPolygons(game, 110), polygons);
  assert.ok(game.changedFiles.has(path));
  assert.match(game.readTextFile(path), /^\/\/ 110\.shp/);
  // A new pic gets a new file.
  assert.equal(game.hasFile('poly/300.shp'), false);
  savePolygons(game, 300, [createPolygon(PolygonType.TotalAccess, pts(1, 2, 3, 4, 5, 60))]);
  assert.deepEqual(loadPolygons(game, 300), [{ type: PolygonType.TotalAccess, name: '', points: pts(1, 2, 3, 4, 5, 60) }]);
  // The game's script language decides the syntax, as in the original.
  game.ini.set('Game', 'Language', 'sci');
  assert.equal(getGameScriptSyntax(game), 'sci');
  savePolygons(game, 110, polygons);
  assert.match(game.readTextFile('poly/110.shp'), /^;;; Sierra Script 1\.0/);
  assert.deepEqual(loadPolygons(game, 110), polygons);
  savePolygons(game, 110, polygons, { syntax: 'studio' });
  assert.match(game.readTextFile('poly/110.shp'), /^\/\/ 110\.shp/);
});
