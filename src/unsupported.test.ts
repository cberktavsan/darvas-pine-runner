import { describe, expect, test } from "bun:test";
import { refuseUnsupported } from "./unsupported";

describe("refuseUnsupported", () => {
  test("names a library import and where it is", () => {
    expect(() =>
      refuseUnsupported('//@version=6\nindicator("lib")\nimport TradingView/ta/7 as tvta\nplot(tvta.ama(close, 10))'),
    ).toThrow("Pine libraries are not supported yet (import TradingView/ta/7 at 3:1)");
  });

  test("names a chart type the runner cannot build", () => {
    expect(() =>
      refuseUnsupported('//@version=6\nindicator("r")\nplot(request.security(ticker.renko(syminfo.tickerid, "ATR", 10), "60", close))'),
    ).toThrow("(ticker.renko at 3:23)");
  });

  test("ignores comments, strings and Heikin Ashi", () => {
    expect(() =>
      refuseUnsupported(`//@version=6
// import TradingView/ta/7 would need a resolver; ticker.kagi(x) too
indicator("ok")
plot(request.security(ticker.heikinashi(syminfo.tickerid), "60", close), title="ticker.linebreak(")`),
    ).not.toThrow();
  });
});
