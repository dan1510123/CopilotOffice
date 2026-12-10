import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import ts from 'typescript';

test('switches between title editors while an earlier save is pending', async ({ page }) => {
  const source = ts.transpileModule(readFileSync('src/ui/sessionTitleEditor.ts', 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  await page.setContent('<div id="host"><span id="a" class="session-title-display" data-agent="a" style="display:inline-block;padding:10px">Alpha</span><span id="b" class="session-title-display" data-agent="b" style="display:inline-block;padding:10px">Beta</span></div>');
  await page.evaluate((code) => {
    const module = {
      exports: {} as {
        beginOtherTitleEditOnPointerDown: (event: PointerEvent, active: string | null, begin: (id: string) => void) => void;
        replaceWithSessionTitleInput: (el: HTMLElement, value: string, save: (value: string) => Promise<void>, end: () => void, error: (error: unknown) => void) => void;
      },
    };
    new Function('module', 'exports', code)(module, module.exports);
    const { beginOtherTitleEditOnPointerDown, replaceWithSessionTitleInput } = module.exports;
    let active: string | null = null;
    const begin = (id: string) => {
      const el = document.getElementById(id)!;
      active = id;
      replaceWithSessionTitleInput(el, id === 'a' ? 'Alpha' : 'Beta', async (value) => {
        document.body.dataset.saved = `${id}:${value}`;
        await new Promise<void>(() => {});
      }, () => { if (active === id) active = null; }, (error) => { throw error; });
    };
    document.getElementById('host')!.addEventListener('pointerdown', (event) => {
      beginOtherTitleEditOnPointerDown(event, active, begin);
    });
    for (const id of ['a', 'b']) {
      document.getElementById(id)!.addEventListener('click', (event) => {
        if (event.target instanceof HTMLInputElement) return;
        begin(id);
      });
    }
  }, source);

  await page.locator('#a').click();
  await page.locator('#a input').fill('Changed');
  await page.locator('#b').click();
  await expect(page.locator('input')).toHaveCount(1);
  await expect(page.locator('#b input')).toBeFocused();
  await expect(page.locator('body')).toHaveAttribute('data-saved', 'a:Changed');
});
