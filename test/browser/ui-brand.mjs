/** 从实际页面解码同源品牌资产，并检查favicon与小尺寸栅格，不注入替代产品UI。 */
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { waitFor } from './cdp.mjs'

export async function auditBrand({ browser, root, check, label }) {
  await waitFor(() => browser.evaluate(`(()=>{const image=document.querySelector('.brand .mark');return image instanceof HTMLImageElement&&image.complete&&image.naturalWidth>0})()`))
  check(`brand_${label}_decoded_and_reserved`, await browser.evaluate(`(()=>{
    const image=document.querySelector('.brand .mark'),rect=image.getBoundingClientRect();
    return rect.width===32&&rect.height===32&&image.alt===''&&image.getAttribute('aria-hidden')==='true';
  })()`))
  check(`brand_${label}_favicon_same_svg`, await browser.evaluate(`(async()=>{
    const icon=document.querySelector('link[rel="icon"]'),image=document.querySelector('.brand .mark');
    if(!icon||icon.type!=='image/svg+xml')return false;
    const [favicon,logo]=await Promise.all([fetch(icon.href),fetch(image.src)]);
    return favicon.status===200&&logo.status===200&&favicon.headers.get('content-type').startsWith('image/svg+xml')&&(await favicon.text())===(await logo.text());
  })()`))
  for (const theme of ['light', 'dark']) {
    await browser.call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] })
    await browser.screenshot(join(root, `fixture-brand-${label}-${theme}.png`))
  }
  await browser.call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] })
  if (label==='login') {
    const raster = await browser.evaluate(`(()=>{
      const output=document.createElement('canvas');output.width=240;output.height=80;
      const destination=output.getContext('2d');destination.imageSmoothingEnabled=false;
      const sizes=[16,32,40];
      const checks=sizes.map((size,index)=>{
        const canvas=document.createElement('canvas');canvas.width=size;canvas.height=size;
        const context=canvas.getContext('2d');context.drawImage(document.querySelector('.brand .mark'),0,0,size,size);
        const pixels=context.getImageData(0,0,size,size).data;let dark=0,orange=0;
        for(let i=0;i<pixels.length;i+=4){if(pixels[i+3]>200){if(pixels[i]<80)dark++;if(pixels[i]>180&&pixels[i+1]>80)orange++;}}
        destination.drawImage(canvas,index*80,0,80,80);
        return dark>size&&orange>size*size/3;
      });
      return {passed:checks.every(Boolean),png:output.toDataURL('image/png').split(',')[1]};
    })()`)
    check('brand_small_16_32_40_raster_keeps_mark', raster.passed)
    await writeFile(join(root, 'fixture-brand-small-raster.png'), Buffer.from(raster.png, 'base64'), { mode: 0o600 })
  }
}
