// Kernel functions that move actors: SetJump, InitBresen, DoBresen, DoAvoider.
// Ports ScummVM's engines/sci/engine/kmovement.cpp.
//
// DoBresen and DoAvoider call methods of the game's objects (canBeHere / cantBeHere, moveDone, doit,
// isBlocked), so they are generators.

import { SciVersion, toSigned } from '../sci-version.js';
import { kSignalHitObstacle } from '../gfx/animate.js';
import { kDirLoopWorker } from './graphics-anim.js';
import { kGetAngleWorker, getRandomBit } from './math.js';

const SIGNAL_REG = 0xffff;

function int16(v) { return (v << 16) >> 16; }

/**
 * Compute "velocity" vector (xStep,yStep)=(vx,vy) for a jump from (0,0) to
 * (dx,dy), with gravity constant gy. The gravity is assumed to be non-negative.
 *
 * If this was ordinary continuous physics, we would compute the desired
 * (floating point!) velocity vector (vx,vy) as follows, under the assumption
 * that vx and vy are linearly correlated by a constant c, i.e., vy = c * vx:
 *    dx = t * vx
 *    dy = t * vy + gy * t^2 / 2
 * => dy = c * dx + gy * (dx/vx)^2 / 2
 * => |vx| = sqrt( gy * dx^2 / (2 * (dy - c * dx)) )
 * Here, the sign of vx must be chosen equal to the sign of dx, obviously.
 *
 * This square root only makes sense in our context if the denominator is
 * positive, or equivalently, (dy - c * dx) must be positive. For simplicity
 * and by symmetry along the x-axis, we assume dx to be positive for all
 * computations, and only adjust for its sign in the end. Switching the sign of
 * c appropriately, we set tmp := (dy + c * dx) and compute c so that this term
 * becomes positive.
 *
 * Remark #1: If the jump is straight up, i.e. dx == 0, then we should not
 * assume the above linear correlation vy = c * vx of the velocities (as vx
 * will be 0, but vy shouldn't be, unless we drop down).
 *
 * Remark #2: We are actually in a discrete setup. The motion is computed
 * iteratively: each iteration, we add vx and vy to the position, then add gy
 * to vy. So the real formula is the following (where t ideally is close to an int):
 *
 *   dx = t * vx
 *   dy = t * vy + gy * t*(t-1) / 2
 *
 * But the solution resulting from that is a lot more complicated, so we use
 * the above approximation instead.
 *
 * Still, what we compute in the end is of course not a real velocity anymore,
 * but an integer approximation, used in an iterative stepping algorithm.
 */
function kSetJump(s, args) {
  // Input data
  const object = args[0];
  let dx = toSigned(args[1]);
  const dy = toSigned(args[2]);
  const gy = toSigned(args[3]);

  // Derived data
  let c;
  let vx = 0; // x velocity
  let vy = 0; // y velocity

  const dxWasNegative = (dx < 0);
  dx = Math.abs(dx);

  // ScummVM asserts gy >= 0.
  if (gy < 0) throw new Error(`SetJump: the gravity of ${s.getObjectName(object) || 'the jump'} is negative (${gy})`);

  if (dx === 0) {
    // Upward jump. Value of c doesn't really matter
    c = 1;
  } else {
    // Compute a suitable value for c respectively tmp.
    // The important thing to consider here is that we want the resulting
    // *discrete* x/y velocities to be not-too-big integers, for a smooth
    // curve (i.e. we could just set vx=dx, vy=dy, and be done, but that
    // is hardly what you would call a parabolic jump, would ya? ;-).
    //
    // So, we make sure that 2.0*tmp will be bigger than dx (that way,
    // we ensure vx will be less than sqrt(gy * dx)).
    if (dx + dy < 0) {
      // dy is negative and |dy| > |dx|
      c = Math.trunc((2 * Math.abs(dy)) / dx);
    } else {
      // dy is either positive, or |dy| <= |dx|
      c = Math.trunc((Math.trunc((dx * 3) / 2) - dy) / dx);

      // We force c to be strictly positive
      if (c < 1) c = 1;
    }
  }
  // POST: c >= 1
  const tmp = c * dx + dy;
  // POST: (dx != 0)  ==>  ABS(tmp) > ABS(dx)
  // POST: (dx != 0)  ==>  ABS(tmp) ~>=~ ABS(dy)

  // Compute x step
  if (tmp !== 0 && dx !== 0) {
    const v = Math.fround(dx * Math.sqrt(gy / (2.0 * tmp)));
    vx = Number.isFinite(v) ? int16(Math.trunc(v)) : 0;
  } else {
    vx = 0;
  }

  // Restore the left/right direction: dx and vx should have the same sign.
  if (dxWasNegative) vx = -vx;

  if ((dy < 0) && (vx === 0)) {
    // Special case: If this was a jump (almost) straight upward, i.e. dy < 0 (upward),
    // and vx == 0 (i.e. no horizontal movement, at least not after rounding), then we
    // compute vy directly.
    // For this, we drop the assumption on the linear correlation of vx and vy (obviously).
    vy = Math.trunc(Math.sqrt(Math.fround(gy * Math.abs(2 * dy)))) + 1;
  } else {
    // As stated above, the vertical direction is correlated to the horizontal by the
    // (non-zero) factor c.
    // Strictly speaking, we should probably be using the value of vx *before* rounding
    // it to an integer... Ah well
    vy = c * vx;
  }

  // Always force vy to be upwards
  vy = -Math.abs(vy);

  s.writeSelector(object, s.sel.xStep, vx & 0xffff);
  s.writeSelector(object, s.sel.yStep, vy & 0xffff);

  return undefined;
}

function kInitBresen(s, args) {
  const mover = args[0];
  const client = s.readSelector(mover, s.sel.client);
  const stepFactor = int16((args.length >= 2) ? args[1] : 1);
  const mover_x = s.readSelectorSigned(mover, s.sel.x);
  const mover_y = s.readSelectorSigned(mover, s.sel.y);
  let client_xStep = int16(s.readSelector(client, s.sel.xStep) * stepFactor);
  const client_yStep = int16(s.readSelector(client, s.sel.yStep) * stepFactor);

  let client_step;
  if (client_xStep < client_yStep) client_step = int16(client_yStep * 2);
  else client_step = int16(client_xStep * 2);

  const deltaX = int16(mover_x - s.readSelector(client, s.sel.x));
  const deltaY = int16(mover_y - s.readSelector(client, s.sel.y));
  let mover_dx = 0;
  let mover_dy = 0;
  let mover_i1 = 0;
  let mover_i2 = 0;
  let mover_di = 0;
  let mover_incr = 0;
  let mover_xAxis = 0;

  for (;;) {
    mover_dx = client_xStep;
    mover_dy = client_yStep;
    mover_incr = 1;

    if (Math.abs(deltaX) >= Math.abs(deltaY)) {
      mover_xAxis = 1;
      if (deltaX < 0) mover_dx = int16(-mover_dx);
      mover_dy = deltaX ? int16(Math.trunc((mover_dx * deltaY) / deltaX)) : 0;
      mover_i1 = int16(((mover_dx * deltaY) - (mover_dy * deltaX)) * 2);
      if (deltaY < 0) {
        mover_incr = -1;
        mover_i1 = int16(-mover_i1);
      }
      mover_i2 = int16(mover_i1 - (deltaX * 2));
      mover_di = int16(mover_i1 - deltaX);
      if (deltaX < 0) {
        mover_i1 = int16(-mover_i1);
        mover_i2 = int16(-mover_i2);
        mover_di = int16(-mover_di);
      }
    } else {
      mover_xAxis = 0;
      if (deltaY < 0) mover_dy = int16(-mover_dy);
      mover_dx = deltaY ? int16(Math.trunc((mover_dy * deltaX) / deltaY)) : 0;
      mover_i1 = int16(((mover_dy * deltaX) - (mover_dx * deltaY)) * 2);
      if (deltaX < 0) {
        mover_incr = -1;
        mover_i1 = int16(-mover_i1);
      }
      mover_i2 = int16(mover_i1 - (deltaY * 2));
      mover_di = int16(mover_i1 - deltaY);
      if (deltaY < 0) {
        mover_i1 = int16(-mover_i1);
        mover_i2 = int16(-mover_i2);
        mover_di = int16(-mover_di);
      }
      break;
    }
    if (client_xStep <= client_yStep) break;
    if (!client_xStep) break;
    if (client_yStep >= Math.abs(mover_dy + mover_incr)) break;

    client_step = int16(client_step - 1);
    if (!client_step) throw new Error(`InitBresen failed for ${s.getObjectName(client) || 'an actor'}: no step size fits its move`);
    client_xStep = int16(client_xStep - 1);
  }

  // set mover
  s.writeSelector(mover, s.sel.dx, mover_dx & 0xffff);
  s.writeSelector(mover, s.sel.dy, mover_dy & 0xffff);
  s.writeSelector(mover, s.sel.b_i1, mover_i1 & 0xffff);
  s.writeSelector(mover, s.sel.b_i2, mover_i2 & 0xffff);
  s.writeSelector(mover, s.sel.b_di, mover_di & 0xffff);
  s.writeSelector(mover, s.sel.b_incr, mover_incr & 0xffff);
  s.writeSelector(mover, s.sel.b_xAxis, mover_xAxis & 0xffff);
  return undefined;
}

/** The property words of an object, to put back if a move turns out to be blocked. */
function backupVariables(s, obj) {
  const size = s.scripts.propertyCount(obj) * 2;
  return s.heap.bytes.slice(obj, obj + size);
}

function restoreVariables(s, obj, backup) {
  s.heap.bytes.set(backup, obj);
}

function* kDoBresen(s, args) {
  const mover = args[0];
  const client = s.readSelector(mover, s.sel.client);
  let completed = false;
  const handleMoveCount = s.features.handleMoveCount();
  /** What ScummVM's s->r_acc holds at the return; undefined leaves the accumulator as it is. */
  let acc;

  if (s.sciVersion >= SciVersion.V1_EGA_ONLY) {
    const client_signal = s.readSelector(client, s.sel.signal);
    s.writeSelector(client, s.sel.signal, client_signal & ~kSignalHitObstacle);
  }

  let mover_moveCnt = 1;
  let client_moveSpeed = 0;
  if (handleMoveCount) {
    mover_moveCnt = s.readSelectorSigned(mover, s.sel.b_movCnt);
    client_moveSpeed = s.readSelectorSigned(client, s.sel.moveSpeed);
    mover_moveCnt = int16(mover_moveCnt + 1);
  }

  if (client_moveSpeed < mover_moveCnt) {
    mover_moveCnt = 0;
    let client_x = s.readSelectorSigned(client, s.sel.x);
    let client_y = s.readSelectorSigned(client, s.sel.y);
    const mover_x = s.readSelectorSigned(mover, s.sel.x);
    const mover_y = s.readSelectorSigned(mover, s.sel.y);
    const mover_xAxis = s.readSelectorSigned(mover, s.sel.b_xAxis);
    const mover_dx = s.readSelectorSigned(mover, s.sel.dx);
    const mover_dy = s.readSelectorSigned(mover, s.sel.dy);
    const mover_incr = s.readSelectorSigned(mover, s.sel.b_incr);
    let mover_i1 = s.readSelectorSigned(mover, s.sel.b_i1);
    let mover_i2 = s.readSelectorSigned(mover, s.sel.b_i2);
    let mover_di = s.readSelectorSigned(mover, s.sel.b_di);
    const mover_org_i1 = mover_i1;
    const mover_org_i2 = mover_i2;
    const mover_org_di = mover_di;

    if (s.sciVersion >= SciVersion.V1_EGA_ONLY) {
      // save current position into mover
      s.writeSelector(mover, s.sel.xLast, client_x & 0xffff);
      s.writeSelector(mover, s.sel.yLast, client_y & 0xffff);
    }

    // Store backups of all client selector variables. We will restore them
    // in case of a collision.
    const clientBackup = backupVariables(s, client);

    if (s.sciVersion <= SciVersion.V1_EGA_ONLY) {
      if (mover_xAxis) {
        if (Math.abs(mover_x - client_x) < Math.abs(mover_dx)) completed = true;
      } else {
        if (Math.abs(mover_y - client_y) < Math.abs(mover_dy)) completed = true;
      }
    } else {
      // SCI1EARLY+ code
      if (mover_xAxis) {
        if (Math.abs(mover_x - client_x) <= Math.abs(mover_dx)) completed = true;
      } else {
        if (Math.abs(mover_y - client_y) <= Math.abs(mover_dy)) completed = true;
      }
    }
    if (completed) {
      client_x = mover_x;
      client_y = mover_y;
    } else {
      client_x = int16(client_x + mover_dx);
      client_y = int16(client_y + mover_dy);
      if (mover_di < 0) {
        mover_di = int16(mover_di + mover_i1);
      } else {
        mover_di = int16(mover_di + mover_i2);
        if (mover_xAxis === 0) {
          client_x = int16(client_x + mover_incr);
        } else {
          client_y = int16(client_y + mover_incr);
        }
      }
    }
    s.writeSelector(client, s.sel.x, client_x & 0xffff);
    s.writeSelector(client, s.sel.y, client_y & 0xffff);

    // Now call client::canBeHere/client::cantBehere to check for collisions
    let collision = false;
    // adding this here for hoyle 3 to get happy. CantBeHere is a dummy in hoyle 3 and acc is != 0 so we would
    //  get a collision otherwise. Resetting the result was always done in SSCI
    s.acc = 0;
    if (s.sel.cantBeHere !== -1) {
      acc = yield s.invoke(client, s.sel.cantBeHere, []);
      if (acc) collision = true;
    } else {
      acc = yield s.invoke(client, s.sel.canBeHere, []);
      if (!acc) collision = true;
    }

    if (collision) {
      // We restore the backup of the client variables
      restoreVariables(s, client, clientBackup);

      mover_i1 = mover_org_i1;
      mover_i2 = mover_org_i2;
      mover_di = mover_org_di;

      const client_signal = s.readSelector(client, s.sel.signal);
      s.writeSelector(client, s.sel.signal, client_signal | kSignalHitObstacle);
    }

    s.writeSelector(mover, s.sel.b_i1, mover_i1 & 0xffff);
    s.writeSelector(mover, s.sel.b_i2, mover_i2 & 0xffff);
    s.writeSelector(mover, s.sel.b_di, mover_di & 0xffff);

    if (s.sciVersion >= SciVersion.V1_EGA_ONLY) {
      // In sci1egaonly this block of code was outside of the main if,
      // but client_x/client_y aren't set there, so it was an
      // uninitialized read in SSCI. (This issue was fixed in sci1early.)
      if (handleMoveCount) s.writeSelector(mover, s.sel.b_movCnt, mover_moveCnt & 0xffff);
      // We need to compare directly in here, complete may have happened during
      //  the current move
      if ((client_x === mover_x) && (client_y === mover_y)) acc = yield s.invoke(mover, s.sel.moveDone, []);
      return acc;
    }
  }

  if (handleMoveCount) s.writeSelector(mover, s.sel.b_movCnt, mover_moveCnt & 0xffff);

  return acc;
}

function* kDoAvoider(s, args) {
  const avoider = args[0];
  const timesStep = int16(args.length > 1 ? args[1] : 1);

  // Note: the avoider must be an object but it may already have been freed.
  //  Avoid:doit calls kDoAvoider multiple times and any of these calls might
  //  result in the avoider being disposed when invoking mover:doit.
  //  This can happen in kq4 early when captured by a witch in room 57.
  if (!s.isObject(avoider)) {
    throw new Error(`DoAvoider() where avoider $${avoider.toString(16)} is not an object`);
  }

  const client = s.readSelector(avoider, s.sel.client);
  let mover = s.readSelector(client, s.sel.mover);
  if (!mover) return SIGNAL_REG;

  // call mover::doit
  yield s.invoke(mover, s.sel.doit, []);

  // Read mover again
  mover = s.readSelector(client, s.sel.mover);
  if (!mover) return SIGNAL_REG;

  const clientX = s.readSelectorSigned(client, s.sel.x);
  const clientY = s.readSelectorSigned(client, s.sel.y);
  const moverX = s.readSelectorSigned(mover, s.sel.x);
  const moverY = s.readSelectorSigned(mover, s.sel.y);
  let avoiderHeading = s.readSelectorSigned(avoider, s.sel.heading);
  let acc;

  // call client::isBlocked
  const blocked = yield s.invoke(client, s.sel.isBlocked, []);

  if (!blocked) {
    // not blocked
    if (avoiderHeading === -1) return SIGNAL_REG;
    avoiderHeading = -1;

    const angle = kGetAngleWorker(s, clientX, clientY, moverX, moverY);

    const clientLooper = s.readSelector(client, s.sel.looper);
    if (!clientLooper) {
      kDirLoopWorker(s, client, angle);
    } else {
      // call looper::doit
      yield s.invoke(clientLooper, s.sel.doit, [angle, client]);
    }
    acc = SIGNAL_REG;
  } else {
    // is blocked
    if (avoiderHeading === -1) avoiderHeading = getRandomBit(s) ? 45 : -45;
    let clientHeading = s.readSelectorSigned(client, s.sel.heading);
    clientHeading = Math.trunc(clientHeading / 45) * 45;

    const clientXstep = int16(s.readSelector(client, s.sel.xStep) * timesStep);
    const clientYstep = int16(s.readSelector(client, s.sel.yStep) * timesStep);
    let newHeading = clientHeading;

    // A heading outside 0..359 never comes round to itself again: ScummVM would not leave this loop.
    for (let tries = 0; ; tries++) {
      let newX = clientX;
      let newY = clientY;
      switch (newHeading) {
        case 45:
        case 90:
        case 135:
          newX = int16(newX + clientXstep);
          break;
        case 225:
        case 270:
        case 315:
          newX = int16(newX - clientXstep);
          break;
        default:
          break;
      }

      switch (newHeading) {
        case 0:
        case 45:
        case 315:
          newY = int16(newY - clientYstep);
          break;
        case 135:
        case 180:
        case 225:
          newY = int16(newY + clientYstep);
          break;
        default:
          break;
      }
      s.writeSelector(client, s.sel.x, newX & 0xffff);
      s.writeSelector(client, s.sel.y, newY & 0xffff);

      // call client::canBeHere
      const canBeHere = yield s.invoke(client, s.sel.canBeHere, []);

      if (canBeHere) {
        acc = newHeading & 0xffff;
        break; // break out
      }

      newHeading += avoiderHeading;
      if (newHeading >= 360) newHeading -= 360;
      if (newHeading < 0) newHeading += 360;
      if (newHeading === clientHeading || tries >= 16) {
        // tried everything
        s.writeSelector(client, s.sel.x, clientX & 0xffff);
        s.writeSelector(client, s.sel.y, clientY & 0xffff);
        acc = SIGNAL_REG;
        break; // break out
      }
    }
  }
  s.writeSelector(avoider, s.sel.heading, avoiderHeading & 0xffff);
  return acc;
}

export const movementKernels = {
  /** SetJump(jump dx dy gravity): sets the jump's xStep and yStep for a leap of (dx, dy). */
  SetJump: kSetJump,
  /** InitBresen(mover [stepFactor]): prepares the mover's line stepping towards its (x, y). */
  InitBresen: kInitBresen,
  /** DoBresen(mover): moves the mover's client one step along the line; a blocked step is undone. */
  DoBresen: kDoBresen,
  /** DoAvoider(avoider [stepFactor]): lets the mover step and looks for a way round when it is blocked. */
  DoAvoider: kDoAvoider,
};
