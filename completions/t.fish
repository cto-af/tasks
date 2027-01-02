function __cto_tasks_complete
    set -l tokens (commandline -opc)
    argparse g/global C/directory= y/yes q/quiet j/json m/markdown a/all l/long 0/null f/file= line= no-git-root batch days= dry-run initial since= timeout= poll= author= if-version= ids h/help -- $tokens[2..-1]
    or return

    if not set -q argv[1]
        printf '%s\n' add a ls list show find count edit del done rm d mv changes watch prune revision which completions install
        return
    end

    switch $argv[1]
        case mv
            if test (count $argv) -eq 2
                __fish_complete_directories
                return
            end
        case show edit del done rm d
        case '*'
            return
    end

    if not set -q argv[2]; or contains -- $argv[1] del done rm d
        set -l scope
        if set -q _flag_global
            set scope -g
        else if set -q _flag_directory
            set scope -C "$_flag_directory"
        end
        t ls --ids $scope
    end
end

function __cto_tasks_command
    set -l tokens (commandline -opc)
    set -l cmd $tokens[2]
    if not set -q tokens[2]; or string match -q -- '-*' "$cmd"
        set cmd list
    end
    contains -- "$cmd" $argv
end

complete -c t -f -a '(__cto_tasks_complete)'
complete -c t -n '__cto_tasks_command list ls find changes watch count show add a edit del done rm d mv' -s C -l directory -x -a '(__fish_complete_directories)' -d 'Select a directory'
complete -c t -n '__cto_tasks_command list ls find changes watch count show add a edit del done rm d mv' -s g -l global -d 'Use the global list'
complete -c t -n '__cto_tasks_command list ls find changes watch show add a edit del done rm d mv which' -s j -l json -d 'Print JSON'
complete -c t -n '__cto_tasks_command list ls find changes watch show add a edit del done rm d mv which' -s m -l markdown -d 'Print Markdown'
complete -c t -n '__cto_tasks_command add a edit mv' -s q -l quiet -d 'Suppress confirmation output'
complete -c t -n '__cto_tasks_command list ls find count changes watch' -s a -l all -d 'Include all lists'
complete -c t -n '__cto_tasks_command list ls find changes watch' -s l -l long -d 'Show timestamps, authors or actors, and full descriptions'
complete -c t -s h -l help -d 'Show help'
complete -c t -n '__cto_tasks_command list ls' -l ids -d 'Print IDs only'
complete -c t -n '__cto_tasks_command changes watch' -s 0 -l null -d 'Terminate records with NUL'
complete -c t -n '__cto_tasks_command watch' -l timeout -x -d 'Stop watching after this many milliseconds'
complete -c t -n '__cto_tasks_command watch' -l poll -x -d 'Polling interval in milliseconds (default 500)'
complete -c t -n '__cto_tasks_command edit del done rm d mv' -l if-version -x -d 'Require the version from task JSON'
complete -c t -n '__cto_tasks_command changes watch' -l since -x -d 'Start after this revision'
complete -c t -n '__cto_tasks_command watch' -l initial -d 'Print current tasks first'
complete -c t -n '__cto_tasks_command add a edit del done rm d mv' -l author -x -d 'Identify the writer'
complete -c t -n '__cto_tasks_command add a' -l batch -d 'Add a JSON array of tasks atomically'
complete -c t -n '__cto_tasks_command prune' -l days -x -d 'Days of history to retain (default 30)'
complete -c t -n '__cto_tasks_command prune' -l dry-run -d 'Only count eligible changes'
complete -c t -n '__cto_tasks_command install' -l no-vscode -d 'Skip the VS Code extension'
complete -c t -n '__cto_tasks_command install' -s y -l yes -d 'Create ~/.agents without prompting'
complete -c t -n '__cto_tasks_command add a' -s f -l file -r -F -d 'Append a source link'
complete -c t -n '__cto_tasks_command add a' -l line -x -d 'Source line number'
complete -c t -n '__cto_tasks_command add a' -l no-git-root -d 'Use the current directory instead of the Git root'
