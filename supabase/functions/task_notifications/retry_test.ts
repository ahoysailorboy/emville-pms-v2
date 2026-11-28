import { retryDelayMs } from "./retry.ts";
Deno.test("Retries back off, cap at one day and keep the first attempt prompt", () => {
  for (
    const [attempts, seconds] of [
      [0, 60],
      [1, 120],
      [6, 3840],
      [10, 61440],
      [11, 86400],
      [171, 86400],
      [-2, 60],
    ]
  ) {
    if (retryDelayMs(attempts) !== seconds * 1000) {
      throw new Error(`Unexpected retry delay for ${attempts}`);
    }
  }
});
