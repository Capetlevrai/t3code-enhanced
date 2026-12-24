// Oh My Pi extension of the "IA locale" provider. Below "high", Muse and Swift Qwen4 are hit or
// miss, so tell the user once per session. An advice only: it never blocks the message, never
// changes the level, and any error is swallowed.
// Same Tetris prompt, judged by a rule-based tester (2026-12-24): Muse 3/5 low, 3/5 medium,
// 14/15 high; Swift Qwen4 2/5 low, 9/10 high.
const ADVISED = /^(muse-glimmer|swift-qwen4)/;
const WEAK = ['off', 'minimal', 'low', 'medium'];

export default function (pi) {
  let told = false;
  // T3 Code drops notices sent while no turn is running: agent_start is the earliest moment.
  pi.on('agent_start', (_event, ctx) => {
    try {
      const level = pi.getThinkingLevel();
      if (told || !WEAK.includes(level) || !ADVISED.test(ctx.model?.id ?? '')) return;
      told = true;
      const name = level.charAt(0).toUpperCase() + level.slice(1);
      ctx.ui.notify(`Raisonnement ${name} : résultats aléatoires avec ce modèle. High ou plus conseillé.`, 'warning');
    } catch {
      // The conversation matters more than the advice.
    }
  });
}
