function __cto_tasks_complete
    set -l tokens (commandline -opc)
    argparse g/global C/directory= q/quiet j/json a/all l/long 0/null ids h/help -- $tokens[2..-1]
    or return

    if not set -q argv[1]
        printf '%s\n' add ls list show find count edit del done rm mv watch which completions
        return
    end

    switch $argv[1]
        case mv
            if test (count $argv) -eq 2
                __fish_complete_directories
                return
            end
        case show edit del done rm
        case '*'
            return
    end

    if not set -q argv[2]; or contains -- $argv[1] del done rm
        set -l scope
        if set -q _flag_global
            set scope -g
        else if set -q _flag_directory
            set scope -C "$_flag_directory"
        end
        t ls --ids $scope
    end
end

complete -c t -f -a '(__cto_tasks_complete)'
complete -c t -s C -l directory -x -a '(__fish_complete_directories)' -d 'Select a directory'
complete -c t -s g -l global -d 'Use the global list'
complete -c t -s j -l json -d 'Print JSON'
complete -c t -s q -l quiet -d 'Suppress confirmation output'
complete -c t -s a -l all -d 'Include all lists'
complete -c t -s l -l long -d 'Show timestamps and full descriptions'
complete -c t -s h -l help -d 'Show help'
complete -c t -n '__fish_seen_subcommand_from list ls' -l ids -d 'Print IDs only'
complete -c t -n '__fish_seen_subcommand_from watch' -s 0 -l null -d 'Terminate records with NUL'
