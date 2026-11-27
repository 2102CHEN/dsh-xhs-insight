/**
 * Browser half: a right-sidebar tab type (with a guide entry) whose body embeds
 * the workbench page, plus a composer button that opens that tab.
 *
 * The tab body is an iframe on purpose: the workbench is a data-dense document
 * (filters, charts, long lists) that already lives at /xhs-insight/ and syncs
 * its theme from this page. Re-implementing it as React components would be a
 * second copy with nothing to gain.
 */
window.__ModuleLoader__.load({
  id: 'dsh-xhs-insight',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const ID = 'xhs-insight';
    const TITLE = '收藏洞察';

    function Panel(props) {
      // The tab body's props carry the session; forwarding it lets the panel's
      // Agent mode resolve a live parent agent on the host side.
      const sid = props?.sessionId || props?.session?.id || props?.session?.sessionId || '';
      const src = '/xhs-insight/?embed=1' + (sid ? '&session=' + encodeURIComponent(sid) : '');
      return h('div', {
        style: {
          display: 'flex',
          flex: '1 1 auto',
          width: '100%',
          height: '100%',
          minHeight: 320,
          minWidth: 0,
          background: 'transparent',
        },
      }, h('iframe', {
        src,
        title: TITLE,
        style: { flex: '1 1 auto', width: '100%', height: '100%', border: 0, display: 'block', background: 'transparent' },
      }));
    }

    function OpenButton(props) {
      const [hover, setHover] = React.useState(false);
      const open = () => {
        try { props.open(); }
        catch (e) { window.open('/xhs-insight/', 'xhs-insight-workbench', 'popup=yes,width=1420,height=940'); }
      };
      return h('button', {
        type: 'button',
        title: '收藏洞察：打开侧栏面板',
        'aria-label': TITLE,
        onClick: open,
        onMouseEnter: () => setHover(true),
        onMouseLeave: () => setHover(false),
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          height: 28,
          padding: '0 10px',
          borderRadius: 8,
          border: '1px solid ' + (hover ? 'currentColor' : 'rgba(127,127,127,.3)'),
          background: hover ? 'rgba(127,127,127,.12)' : 'transparent',
          color: 'inherit',
          cursor: 'pointer',
          fontSize: 12,
          fontFamily: 'inherit',
          lineHeight: 1,
          whiteSpace: 'nowrap',
          opacity: hover ? 1 : 0.82,
          transition: 'opacity .15s, background .15s, border-color .15s',
        },
      },
        h('svg', {
          width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none',
          stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round',
          'aria-hidden': true,
        }, h('path', { d: 'M12 3.2l2 5.6 5.6 2-5.6 2-2 5.6-2-5.6-5.6-2 5.6-2z' })),
        TITLE,
      );
    }

    return {
      inject: ['slots', 'sidebarRightTabs', 'sidebarRight'],
      apply(ctx) {
        // Stage one: what the type is. No `patterns` makes it a page type, opened by kind.
        ctx.effect(() => ctx.sidebarRightTabs.register({
          id: ID,
          kind: ID,
          title: () => TITLE,
          guide: [{
            id: ID,
            order: 60,
            title: () => TITLE,
            description: () => '读取并分析你的小红书收藏',
          }],
        }), 'xhs-insight: tab type');

        // Stage two: the body under the same key.
        ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register(
          { name: 'sidebar.right.pane.tab', key: ID },
          Panel,
        ));

        // Chat-side entry point: same surface, no popup.
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register(
          { name: 'conversation.composer.dock', id: ID, order: 40, inject: () => ({ open: () => ctx.sidebarRight.openTab(ID) }) },
          OpenButton,
        ));
      },
    };
  },
});
