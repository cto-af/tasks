(() => {
    const api = acquireVsCodeApi();
    const main = document.querySelector('main');
    const paths = {
        edit: 'M3 13l1-4 8-8 3 3-8 8-4 1zm7-10 3 3',
        send: 'M1 7l14-6-5 14-3-6-6-2zm6 2 8-8',
        add: 'M8 2v12M2 8h12',
        openSource: 'M8 3H2v11h11V8M9 1h6v6M15 1l-8 8',
    };

    function element(tag, cls, text) {
        const node = document.createElement(tag);
        node.className = cls;
        if (text !== undefined) {
            node.textContent = text;
        }
        return node;
    }

    function button(action, title, data, text) {
        const node = element('button', action, text);
        node.title = title;
        node.setAttribute('aria-label', title);
        node.onclick = () => api.postMessage({action, ...data});
        if (!text) {
            const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
            svg.setAttribute('viewBox', '0 0 16 16');
            const path = document.createElementNS(svg.namespaceURI, 'path');
            path.setAttribute('d', paths[action]);
            svg.append(path);
            node.append(svg);
        }
        return node;
    }

    let hoverDelay;
    let dismissHover;
    window.addEventListener('keydown', event => {
        if (event.key === 'Escape') {
            dismissHover?.();
        }
    });
    window.addEventListener('scroll', () => dismissHover?.());
    window.addEventListener('resize', () => dismissHover?.());

    function attachHover(row, task) {
        let timer;
        let panel;
        function hide() {
            clearTimeout(timer);
            panel?.remove();
            panel = undefined;
            if (dismissHover === hide) {
                dismissHover = undefined;
            }
        }
        function show() {
            if (!row.isConnected || panel) {
                return;
            }
            const {top, bottom} = row.getBoundingClientRect();
            const below = window.innerHeight - bottom;
            panel = element('div', 'hover', task.tooltip);
            const metadata = element('div', 'metadata');
            if (task.author) {
                metadata.append(element('strong', 'author', task.author));
            }
            metadata.append(element('time', 'created', task.created));
            panel.append(metadata);
            panel.setAttribute('role', 'tooltip');
            if (below >= top) {
                panel.style.top = bottom + 'px';
            } else {
                panel.style.bottom = (window.innerHeight - top) + 'px';
            }
            panel.style.maxHeight = Math.max(0, Math.max(top, below) - 4) + 'px';
            row.append(panel);
        }

        row.addEventListener('pointerleave', hide);
        row.addEventListener('pointerover', event => {
            if (event.target.closest('button, input')) {
                hide();
            } else if (!panel) {
                dismissHover?.();
                dismissHover = hide;
                timer = setTimeout(show, hoverDelay);
            }
        });
    }

    function taskRow(task) {
        const ref = {uuid: task.uuid, version: task.version};
        const row = element('div', 'task');
        row.id = task.uuid;
        row.tabIndex = 0;
        attachHover(row, task);
        row.setAttribute('role', 'group');
        row.setAttribute('aria-label', (task.fresh ? 'New task ' : 'Task ') + task.id + ': ' + task.text);
        row.dataset.vscodeContext = JSON.stringify({
            ...ref, webviewSection: 'task', hasSource: task.source,
            taskGitHub: task.github, preventDefaultContextMenuItems: true,
        });
        const check = element('input', 'done');
        check.type = 'checkbox';
        check.title = 'Mark Task as Done';
        check.setAttribute('aria-label', 'Complete task ' + task.id);
        check.onchange = () => {
            check.checked = false;
            api.postMessage({action: 'done', ...ref});
        };
        const body = element('div', 'body', task.text);
        const id = element('strong', 'id', task.id);
        const actions = element('div', 'actions');
        if (task.source) {
            actions.append(button('openSource', 'Open Source Location', ref));
        }
        actions.append(button('edit', 'Edit Task', ref), button('send', 'Send Task to Assistant…', ref));
        row.append(check, id, body, actions);
        if (task.fresh) {
            const dot = element('span', 'new');
            dot.title = 'New';
            id.append(dot);
        }
        row.onclick = event => {
            if (!event.target.closest('button, input') && !window.getSelection().toString()) {
                row.focus();
            }
        };
        row.onkeydown = event => {
            if (event.target !== row) {
                return;
            }
            if (event.key === 'Enter') {
                api.postMessage({action: 'edit', ...ref});
            } else if (event.key === ' ') {
                event.preventDefault();
                check.click();
            }
        };
        return row;
    }

    function folderView(folder, grouped) {
        const section = element('section', 'folder');
        section.id = 'folder:' + folder.cwd;
        if (grouped) {
            const head = element('header', 'header');
            const toggle = button('collapse', folder.cwd, {cwd: folder.cwd, collapsed: !folder.collapsed}, folder.name);
            toggle.setAttribute('aria-expanded', String(!folder.collapsed));
            head.append(toggle, element('span', 'count', folder.tasks.length));
            if (folder.unread) {
                head.append(element('span', 'badge', folder.unread + ' unread'));
            }
            head.append(button('add', 'Add Task', {cwd: folder.cwd}));
            section.append(head);
        }
        if (!folder.collapsed) {
            for (const task of folder.tasks) {
                section.append(taskRow(task));
            }
            if (!folder.tasks.length) {
                section.append(button('add', 'Add Task', {cwd: folder.cwd}, 'Add Task'));
            }
        }
        return section;
    }

    main.onkeydown = event => {
        const rows = Array.from(main.querySelectorAll('.task, .collapse'));
        const index = rows.indexOf(event.target.closest('.task, .collapse'));
        if (index < 0) {
            return;
        }
        const next = {ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: rows.length - 1}[event.key];
        if (rows[next]) {
            event.preventDefault();
            rows[next].focus();
        }
    };

    window.addEventListener('message', ({data}) => {
        const active = document.activeElement;
        const previous = active.closest('[id]')?.id;
        const index = Array.from(main.querySelectorAll('.task')).indexOf(active.closest('.task'));
        const scroll = window.scrollY;
        const content = document.createDocumentFragment();
        hoverDelay = data.hoverDelay;
        main.style.setProperty('--lines', Math.max(1, data.lines));
        if (data.status) {
            content.append(element('p', 'status', data.status));
        }
        for (const folder of data.folders) {
            content.append(folderView(folder, data.folders.length > 1));
        }
        dismissHover?.();
        main.replaceChildren(content);
        const target = data.reveal && document.getElementById(data.reveal);
        if (target) {
            target.focus({preventScroll: true});
            target.scrollIntoView({block: 'nearest'});
            api.postMessage({action: 'selected', uuid: data.reveal});
        } else if (previous) {
            const row = document.getElementById(previous);
            const tasks = main.querySelectorAll('.task');
            const control = row && active.matches('button,input') && row.querySelector('.' + active.className);
            (control || row || tasks[Math.min(index, tasks.length - 1)])?.focus({preventScroll: true});
            window.scrollTo(0, scroll);
        }
    });
    api.postMessage({action: 'ready'});
})();
