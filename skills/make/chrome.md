# Showing a website from the user's Chrome

Chrome has the user's logins and shows what they see. You drive it, save pictures, and the beats use those pictures. `vm build` then needs no browser.

## 1. Connect

1. Call the `claude-in-chrome` skill, then load all tools in one ToolSearch: `select:mcp__claude-in-chrome__tabs_context_mcp,mcp__claude-in-chrome__tabs_create_mcp,mcp__claude-in-chrome__tabs_close_mcp,mcp__claude-in-chrome__browser_batch,mcp__claude-in-chrome__navigate,mcp__claude-in-chrome__computer,mcp__claude-in-chrome__read_page,mcp__claude-in-chrome__get_page_text,mcp__claude-in-chrome__find,mcp__claude-in-chrome__javascript_tool`.
2. `tabs_context_mcp` with `createIfEmpty: true`. It lists only the tabs in Claude's tab group. If the page the user means is there, use that tab. Otherwise open its address in a new tab: the user's login works there too.
3. No address, and no tab that fits → ask for the address once.

The extension is missing or does not answer → say so in one line. Then use `vm app set web.url` for a page that needs no login, or `vm walk web`.

## 2. Plan

Look at the pages as text with `read_page` (`filter: "interactive"`) or `find`. Put `web https://the-site.com` in the plan's `runs` for every site that is not local, and name the pages in the plan table. Any step that sends, saves, buys or deletes something is listed there too, and is done only after the user approved it. Never log in for the user: ask them to do it in that tab.

## 3. Take the pictures

For every beat, in one `browser_batch`: the actions, `wait` 1, the script below, then `computer` `screenshot` with `save_to_disk: true`. Do not use `scale`: it also shrinks the saved file.

```js
const hide=[];hide.forEach(s=>document.querySelectorAll(s).forEach(e=>e.style.filter='blur(9px)'));const n=new Set;[`${innerWidth}x${innerHeight}`,location.origin+location.pathname,...[...document.querySelectorAll('h1,h2,h3,button,a,input,select,textarea,[role=button],[role=tab],[role=dialog],form,table,main,section[id],div[id],aside[id]')].flatMap(e=>{const r=e.getBoundingClientRect(),b=[r.x,r.y,r.width,r.height].map(Math.round);const box=e.matches('form,table,main,section,div,aside');const t=box?'#'+(e.id||e.localName):(e.matches('input,select,textarea')?e.labels?.[0]?.innerText||e.placeholder||e.name||e.id:e.innerText||e.ariaLabel||'').trim().replace(/\s+/g,' ').slice(0,50);return !t||n.has(t)||b[2]<8||b[3]<8||b[0]<0||b[1]<0||b[0]+b[2]>innerWidth||b[1]+b[3]>innerHeight?[]:(n.add(t),[`${t} [${b}]`])}).slice(0,60)]
```

It returns the size of the page, its address, and the visible elements with their place. Put CSS selectors in `hide` for names, emails, balances and anything else personal: they are blurred in the picture. Look at the picture that comes back before you keep it. A page that shows a password, key or token is never saved.

Then, with the saved path, the size and the address: `vm shot <saved file> 1728x881 https://the-site.com/orders`. It prints the name to use, such as `walk/3.png`.

## 4. Use them

```json
{ "type": "screen", "target": "web", "title": "The orders page", "beats": [
  { "shot": "walk/3.png", "mark": [187, 144, 1354, 133], "say": "…" } ] }
```

`mark` is the place the script printed, unchanged. Leave it out to show the whole page.

## 5. Finish

Close the tabs you opened. Rebuilding a sentence needs no browser. When the site itself changed, take the pictures again.
