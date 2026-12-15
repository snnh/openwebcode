#include "fs_platform.h"
#ifndef _WIN32
#include "../path_policy.h"
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <pthread.h>
#include <sys/inotify.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>
#ifndef PATH_MAX
#define PATH_MAX 4096
#endif

static owc_fs_error err(void){if(errno==ENOENT)return OWC_FS_NOT_FOUND;if(errno==EACCES||errno==EPERM)return OWC_FS_PERMISSION_DENIED;if(errno==ELOOP||errno==ENOTDIR)return OWC_FS_OUTSIDE_ROOT;return OWC_FS_IO_ERROR;}
static int deny_hit(int fd);
static int component_bad(const char *s,size_t n){return !n||(n==1&&s[0]=='.')||(n==2&&s[0]=='.'&&s[1]=='.')||memchr(s,'/',n)!=NULL;}
static owc_fs_error parent_fd(const char *root,const char *path,int *parent,char **leaf){int fd,nfd;const char *p=path,*slash;size_t n;char *part;
 /* Absolute paths were already checked against the session roots by the RPC layer; walk from the filesystem root instead. The per-component O_NOFOLLOW openat below still pins the object to the textual path. */
 if(path[0]=='/'){fd=open("/",O_RDONLY|O_DIRECTORY|O_CLOEXEC);p=path+1;}else{fd=open(root,O_RDONLY|O_DIRECTORY|O_CLOEXEC|O_NOFOLLOW);if(p[0]=='.'&&p[1]=='/')p+=2;}if(fd<0)return err();
 while((slash=strchr(p,'/'))!=NULL){n=(size_t)(slash-p);if(component_bad(p,n)){close(fd);return OWC_FS_OUTSIDE_ROOT;}part=(char*)malloc(n+1);if(!part){close(fd);return OWC_FS_NO_MEMORY;}memcpy(part,p,n);part[n]=0;nfd=openat(fd,part,O_RDONLY|O_DIRECTORY|O_CLOEXEC|O_NOFOLLOW);free(part);if(nfd<0){owc_fs_error e=err();close(fd);return e;}close(fd);fd=nfd;p=slash+1;}
 n=strlen(p);if(component_bad(p,n)){close(fd);return OWC_FS_OUTSIDE_ROOT;}*leaf=(char*)malloc(n+1);if(!*leaf){close(fd);return OWC_FS_NO_MEMORY;}memcpy(*leaf,p,n+1);*parent=fd;return OWC_FS_OK;}
static owc_fs_error parent_fd_create(const char *root,const char *path,int create_dirs,int *parent,char **leaf){int fd,nfd;const char *p=path,*slash;size_t n;char *part;
 if(path[0]=='/'){fd=open("/",O_RDONLY|O_DIRECTORY|O_CLOEXEC);p=path+1;}else fd=open(root,O_RDONLY|O_DIRECTORY|O_CLOEXEC|O_NOFOLLOW);if(fd<0)return err();
 while((slash=strchr(p,'/'))!=NULL){n=(size_t)(slash-p);if(component_bad(p,n)){close(fd);return OWC_FS_OUTSIDE_ROOT;}part=(char*)malloc(n+1);if(!part){close(fd);return OWC_FS_NO_MEMORY;}memcpy(part,p,n);part[n]=0;nfd=openat(fd,part,O_RDONLY|O_DIRECTORY|O_CLOEXEC|O_NOFOLLOW);if(nfd<0&&errno==ENOENT&&create_dirs){if(mkdirat(fd,part,0700)==0)nfd=openat(fd,part,O_RDONLY|O_DIRECTORY|O_CLOEXEC|O_NOFOLLOW);}free(part);if(nfd<0){owc_fs_error e=err();close(fd);return e;}close(fd);fd=nfd;p=slash+1;}
 n=strlen(p);if(component_bad(p,n)){close(fd);return OWC_FS_OUTSIDE_ROOT;}*leaf=(char*)malloc(n+1);if(!*leaf){close(fd);return OWC_FS_NO_MEMORY;}memcpy(*leaf,p,n+1);*parent=fd;return OWC_FS_OK;}
/* O_NONBLOCK on purpose: open(2) on a FIFO blocks until a writer appears, and
 * the S_ISREG check that rejects FIFOs/self-pipes/sockets ran only after a
 * successful open - one FIFO in the workspace hung fs.read / fs.stat /
 * fs.hash forever and, since the RPC dispatch loop is single-threaded,
 * stalled every session with it.  With O_NONBLOCK the open returns
 * immediately; regular files and directories get the flag cleared again so
 * downstream reads keep their blocking semantics (it is a no-op for regular
 * files on Linux, the explicit clear keeps the intent readable).  Non-regular,
 * non-directory objects stay open just long enough for fstat: the read paths
 * reject them via their S_ISREG check, fs.stat reports type "other". */
static owc_fs_error open_item(const char *root,const char *path,int flags,int *fd){int p=-1;char *leaf=NULL;owc_fs_error e;struct stat st;
 if(!strcmp(path,".")){*fd=open(root,flags|O_CLOEXEC|O_NOFOLLOW|O_NONBLOCK);}else{e=parent_fd(root,path,&p,&leaf);if(e)return e;*fd=openat(p,leaf,flags|O_CLOEXEC|O_NOFOLLOW|O_NONBLOCK);free(leaf);close(p);}
 if(*fd<0)return err();
 if(fstat(*fd,&st)==0&&(S_ISREG(st.st_mode)||S_ISDIR(st.st_mode))){int state=fcntl(*fd,F_GETFL);if(state>=0)(void)fcntl(*fd,F_SETFL,state&~O_NONBLOCK);}
 if(deny_hit(*fd)){close(*fd);return OWC_FS_OUTSIDE_ROOT;}return OWC_FS_OK;}
owc_fs_error owc_fs_platform_read(const char *root,const char *path,owc_fs_bytes *b){int fd;struct stat st;size_t used=0,cap;ssize_t n;owc_fs_error e=open_item(root,path,O_RDONLY,&fd);if(e)return e;if(fstat(fd,&st)||!S_ISREG(st.st_mode)||st.st_size<0||(unsigned long long)st.st_size>OWC_FS_MAX_FILE_SIZE){close(fd);return OWC_FS_IO_ERROR;}cap=st.st_size>0?(size_t)st.st_size:1;b->data=(unsigned char*)malloc(cap+1);if(!b->data){close(fd);return OWC_FS_NO_MEMORY;}while((n=read(fd,b->data+used,cap-used))>0){used+=(size_t)n;if(used==cap){unsigned char *q;if(cap>=OWC_FS_MAX_FILE_SIZE){free(b->data);close(fd);return OWC_FS_IO_ERROR;}cap=cap>OWC_FS_MAX_FILE_SIZE/2?OWC_FS_MAX_FILE_SIZE:cap*2;q=(unsigned char*)realloc(b->data,cap+1);if(!q){free(b->data);close(fd);return OWC_FS_NO_MEMORY;}b->data=q;}}close(fd);if(n<0){free(b->data);return err();}b->length=used;b->data[used]=0;return OWC_FS_OK;}
owc_fs_error owc_fs_platform_read_binary(const char *root,const char *path,size_t limit,owc_fs_bytes *b,int *truncated){int fd;struct stat st;size_t want;ssize_t n;owc_fs_error e=open_item(root,path,O_RDONLY,&fd);if(e)return e;if(fstat(fd,&st)||!S_ISREG(st.st_mode)||st.st_size<0){close(fd);return OWC_FS_IO_ERROR;}*truncated=(unsigned long long)st.st_size>(unsigned long long)limit;want=*truncated?limit:(size_t)st.st_size;b->data=(unsigned char*)malloc(want+1);if(!b->data){close(fd);return OWC_FS_NO_MEMORY;}b->length=0;while(b->length<want){n=read(fd,b->data+b->length,want-b->length);if(n<=0){free(b->data);b->data=NULL;b->length=0;close(fd);return n<0?err():OWC_FS_IO_ERROR;}b->length+=(size_t)n;}close(fd);b->data[b->length]=0;return OWC_FS_OK;}
owc_fs_error owc_fs_platform_write(const char *root,const char *path,const unsigned char *data,size_t length,int create_dirs){
    int p=-1,fd=-1; char *leaf=NULL,*tmp=NULL; owc_fs_error e; size_t i,done=0,nlen; ssize_t n;
    struct stat existing; int have_existing=0; struct timespec ts;
    e=parent_fd_create(root,path,create_dirs,&p,&leaf);
    if(e)return e;
    if(fstatat(p,leaf,&existing,AT_SYMLINK_NOFOLLOW)==0 && S_ISREG(existing.st_mode)) have_existing=1;
    (void)clock_gettime(CLOCK_MONOTONIC,&ts);
    nlen=strlen(leaf)+128;
    tmp=(char*)malloc(nlen);
    if(!tmp){close(p);free(leaf);return OWC_FS_NO_MEMORY;}
    for(i=0;i<128;i++){
        snprintf(tmp,nlen,".%s.owc-%ld-%lld-%lld-%llu.tmp",leaf,(long)getpid(),(long long)ts.tv_sec,(long long)ts.tv_nsec,(unsigned long long)i);
        fd=openat(p,tmp,O_WRONLY|O_CREAT|O_EXCL|O_CLOEXEC|O_NOFOLLOW,0600);
        if(fd>=0)break;
        if(errno!=EEXIST)break;
    }
    if(fd<0){e=err();goto done;}
    if(have_existing){
        /* Preserve permissions/ownership when replacing an existing regular file
         * (the temporary inode starts as 0600 and would otherwise drop exec bits). */
        if(fchown(fd,existing.st_uid,existing.st_gid)!=0){/* best-effort: non-root cannot change owner; keep temp inode owner */}
        if(fchmod(fd,existing.st_mode & 0777)!=0){e=err();goto done;}
    }
    while(done<length){
        n=write(fd,data+done,length-done);
        if(n<=0){e=OWC_FS_IO_ERROR;goto done;}
        done+=(size_t)n;
    }
    if(fsync(fd)||close(fd)){fd=-1;e=OWC_FS_IO_ERROR;goto done;}
    fd=-1;
    if(renameat(p,tmp,p,leaf)){e=err();goto done;}
    e=OWC_FS_OK;
done:
    if(fd>=0)close(fd);
    if(e!=OWC_FS_OK&&tmp)unlinkat(p,tmp,0);
    close(p);free(tmp);free(leaf);return e;
}
static void fill(const struct stat *s,owc_fs_stat_result *r){r->type=S_ISREG(s->st_mode)?OWC_FS_TYPE_FILE:S_ISDIR(s->st_mode)?OWC_FS_TYPE_DIRECTORY:OWC_FS_TYPE_OTHER;r->size=(unsigned long long)s->st_size;r->modified_ms=(long long)s->st_mtim.tv_sec*1000+s->st_mtim.tv_nsec/1000000;}
owc_fs_error owc_fs_platform_stat(const char *root,const char *path,owc_fs_stat_result *r){int fd;struct stat s;owc_fs_error e=open_item(root,path,O_RDONLY,&fd);if(e)return e;if(fstat(fd,&s)){close(fd);return err();}close(fd);fill(&s,r);return OWC_FS_OK;}
owc_fs_error owc_fs_platform_list(const char *root,const char *path,owc_fs_list_result *r){
    int fd; DIR *d; struct dirent *de; size_t capacity=0;
    owc_fs_error e=open_item(root,path,O_RDONLY|O_DIRECTORY,&fd);
    if(e)return e;
    d=fdopendir(fd);
    if(!d){close(fd);return err();}
    while((de=readdir(d))){
        struct stat s; owc_fs_entry *q;
        if(!strcmp(de->d_name,".")||!strcmp(de->d_name,".."))continue;
        if(r->count>=OWC_FS_MAX_LIST_ENTRIES){r->truncated=1;break;}
        if(fstatat(fd,de->d_name,&s,AT_SYMLINK_NOFOLLOW)||S_ISLNK(s.st_mode))continue;
        if(r->count==capacity){
            size_t next=capacity?capacity*2:16;
            if(next>OWC_FS_MAX_LIST_ENTRIES)next=OWC_FS_MAX_LIST_ENTRIES;
            q=(owc_fs_entry*)realloc(r->entries,next*sizeof(*q));
            if(!q){closedir(d);owc_fs_list_free(r);return OWC_FS_NO_MEMORY;}
            r->entries=q; capacity=next;
        }
        r->entries[r->count].name=strdup(de->d_name);
        if(!r->entries[r->count].name){closedir(d);owc_fs_list_free(r);return OWC_FS_NO_MEMORY;}
        r->entries[r->count].type=S_ISREG(s.st_mode)?OWC_FS_TYPE_FILE:S_ISDIR(s.st_mode)?OWC_FS_TYPE_DIRECTORY:OWC_FS_TYPE_OTHER;
        r->entries[r->count].size=(unsigned long long)s.st_size;
        r->count++;
    }
    closedir(d);
    return OWC_FS_OK;
}

/* Linux inotify is deliberately non-recursive: recursive watches need one
 * descriptor per child directory and would need a separate descriptor budget.
 * The capability reply advertises this limitation to callers. */
struct owc_fs_watch { int notify,directory,descriptor; };
static const char *watch_kind(uint32_t mask){return mask&IN_CREATE?"created":mask&IN_DELETE?"deleted":mask&(IN_MOVED_FROM|IN_MOVED_TO)?"renamed":"changed";}
owc_fs_error owc_fs_platform_watch_open(const char *root,const char *path,int recursive,owc_fs_watch **result){owc_fs_watch *watch;char proc_path[64];owc_fs_error error;if(!result||recursive)return OWC_FS_INVALID_ARGUMENT;*result=NULL;watch=(owc_fs_watch*)calloc(1,sizeof(*watch));if(!watch)return OWC_FS_NO_MEMORY;watch->directory=-1;watch->notify=inotify_init1(IN_NONBLOCK|IN_CLOEXEC);if(watch->notify<0){free(watch);return err();}error=open_item(root,path,O_RDONLY|O_DIRECTORY,&watch->directory);if(error){close(watch->notify);free(watch);return error;}snprintf(proc_path,sizeof(proc_path),"/proc/self/fd/%d",watch->directory);watch->descriptor=inotify_add_watch(watch->notify,proc_path,IN_CREATE|IN_DELETE|IN_MOVED_FROM|IN_MOVED_TO|IN_CLOSE_WRITE|IN_ATTRIB|IN_DELETE_SELF|IN_MOVE_SELF);if(watch->descriptor<0){close(watch->directory);close(watch->notify);free(watch);return err();}*result=watch;return OWC_FS_OK;}
owc_fs_error owc_fs_platform_watch_poll(owc_fs_watch *watch,size_t maximum_events,owc_fs_watch_result *result){unsigned char buffer[8192];ssize_t bytes;size_t offset=0;if(!watch||!result)return OWC_FS_INVALID_ARGUMENT;bytes=read(watch->notify,buffer,sizeof(buffer));if(bytes<0){if(errno==EAGAIN||errno==EWOULDBLOCK)return OWC_FS_OK;return err();}while(offset<(size_t)bytes&&result->count<maximum_events){struct inotify_event *event=(struct inotify_event*)(buffer+offset);owc_fs_watch_event *grown;char *path,*end;if((size_t)bytes-offset<sizeof(*event)||(size_t)bytes-offset<sizeof(*event)+event->len){owc_fs_watch_result_free(result);return OWC_FS_IO_ERROR;}if(event->mask&IN_Q_OVERFLOW){result->overflow=1;offset+=sizeof(*event)+event->len;continue;}if(!event->len){result->overflow=1;offset+=sizeof(*event)+event->len;continue;}end=(char*)memchr(event->name,0,event->len);if(!end||!owc_fs_utf8_valid(event->name,(size_t)(end-event->name))){result->overflow=1;offset+=sizeof(*event)+event->len;continue;}path=strdup(event->name);if(!path){owc_fs_watch_result_free(result);return OWC_FS_NO_MEMORY;}grown=(owc_fs_watch_event*)realloc(result->events,(result->count+1)*sizeof(*grown));if(!grown){free(path);owc_fs_watch_result_free(result);return OWC_FS_NO_MEMORY;}result->events=grown;result->events[result->count].path=path;result->events[result->count].kind=watch_kind(event->mask);result->count++;offset+=sizeof(*event)+event->len;}if(offset<(size_t)bytes)result->overflow=1;return OWC_FS_OK;}
void owc_fs_platform_watch_close(owc_fs_watch *watch){if(!watch)return;if(watch->descriptor>=0)inotify_rm_watch(watch->notify,watch->descriptor);if(watch->directory>=0)close(watch->directory);if(watch->notify>=0)close(watch->notify);free(watch);}
/* Deny roots are re-checked against the opened object itself: the RPC layer's
 * textual path comparison cannot see hard links (a second name for a denied
 * inode) or bind mounts.  Each deny root is canonicalized with realpath() and,
 * when it exists, remembered by (dev, ino); every successful open is then
 * checked by inode and by its kernel-resolved path (/proc/self/fd, F_GETPATH
 * on macOS).  Directories cannot be hard linked, so an inode hit on the final
 * component is sufficient for the file-shaped deny entries (".env" etc.);
 * the resolved-path prefix check covers bind mounts of denied directories. */
typedef struct { char *path; unsigned long long dev, ino; int has_ino; } deny_root_entry;
/* Thread-local exactly like the Windows counterpart (fs_win.c): background
 * index/grep/glob job worker threads and the RPC dispatch thread publish the
 * policy of the session they work for.  A process-wide list let a worker's
 * publish overwrite (or clear) the main thread's roots, so fs.* deny checks
 * ran against the wrong policy set and the worker's narrower list let
 * hard-link/bind-mount aliases of a denied path slip through on the main
 * thread.  Each thread owns its copies and frees them on its next publish;
 * every worker clears its own list before returning. */
#define OWC_THREAD_LOCAL _Thread_local
static OWC_THREAD_LOCAL deny_root_entry *g_deny = NULL;
static OWC_THREAD_LOCAL size_t g_deny_count = 0;
static int deny_hit(int fd){size_t i;int hit=0;if(g_deny_count){struct stat st;char resolved[PATH_MAX];ssize_t len=-1;if(fstat(fd,&st)==0){for(i=0;i<g_deny_count;i++)if(g_deny[i].has_ino&&g_deny[i].dev==(unsigned long long)st.st_dev&&g_deny[i].ino==(unsigned long long)st.st_ino){hit=1;break;}}
 if(!hit){
#ifdef __APPLE__
  if(fcntl(fd,F_GETPATH,resolved)==0)len=(ssize_t)strlen(resolved);
#else
  {char link[64];snprintf(link,sizeof(link),"/proc/self/fd/%d",fd);len=readlink(link,resolved,sizeof(resolved)-1);if(len>=0)resolved[len]=0;}
#endif
  if(len>0){for(i=0;i<g_deny_count;i++)if(g_deny[i].path&&owc_path_is_within(resolved,g_deny[i].path)){hit=1;break;}}
 }}
 return hit;}
void owc_fs_platform_set_deny_roots(const char *const *roots,size_t count){deny_root_entry *list=NULL;size_t i;if(count){list=(deny_root_entry*)calloc(count,sizeof(*list));if(!list)count=0;}
 for(i=0;i<count;i++){char *resolved=realpath(roots[i],NULL);struct stat st;list[i].path=resolved?resolved:strdup(roots[i]);if(!list[i].path)continue;if(stat(list[i].path,&st)==0){list[i].dev=(unsigned long long)st.st_dev;list[i].ino=(unsigned long long)st.st_ino;list[i].has_ino=1;}}
 for(i=0;i<g_deny_count;i++)free(g_deny[i].path);
 free(g_deny);g_deny=list;g_deny_count=count;}
/* Bind links are a Windows-only feature; no redirection exemption is ever
 * needed on POSIX. */
void owc_fs_platform_set_bind_links(const char *const *virt_paths,const char *const *backing_paths,size_t count){(void)virt_paths;(void)backing_paths;(void)count;}
#endif
