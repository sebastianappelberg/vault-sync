declare function require(module: "child_process"): {
  execFile(command: string, args: string[], options: { env: object; timeout: number },
    callback: (error: unknown) => void): void;
};

// Apply the move restriction at birth. Setting an ACL on a directory
// reopened after mkdtemp could change an unrelated replacement.
const create = String.raw`
function run(args) {
  function check(ok) { if (!ok) throw Error(); }
  var ptr = "void *", str = "char *", int = "int";
  ObjC.bindFunction("acl_from_text", [ptr, [str]]);
  ObjC.bindFunction("filesec_init", [ptr, []]);
  ObjC.bindFunction("filesec_set_property", [int, [ptr, int, ptr]]);
  ObjC.bindFunction("calloc", [ptr, ["unsigned long", "unsigned long"]]);
  ObjC.bindFunction("mkdirx_np", [int, [str, ptr]]);
  var sec = $.filesec_init(), mode = $.calloc(2, 1), address = Ref("void **");
  var acl = $.acl_from_text("!#acl 1\ngroup:ABCDEFAB-CDEF-ABCD-EFAB-CDEF0000000C:::deny:delete\n");
  check(sec && mode && acl);
  mode[0] = 192;
  mode[1] = 1;
  address[0] = acl;
  check($.filesec_set_property(sec, 4, mode) === 0);
  check($.filesec_set_property(sec, 5, address) === 0);
  check($.mkdirx_np(args[0], sec) === 0);
}
`;

export const macDirectory = /^\/private\/tmp\/forge-sync-[0-9a-f-]{36}$/;
export const macDirectoryName = () => "/private/tmp/forge-sync-" + crypto.randomUUID();

export async function makeMacDirectory(name: string) {
  await new Promise<void>((resolve, reject) => {
    require("child_process").execFile("/usr/bin/osascript", ["-l", "JavaScript", "-e", create, name],
      { env: {}, timeout: 30000 }, error => error ? reject(error) : resolve());
  });
  return name;
}
