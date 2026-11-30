subprojects {
    apply(plugin = "java")
    group = "arena"
    version = "0.1.0"
    repositories {
        mavenCentral()
        maven("https://repo.papermc.io/repository/maven-public/")
    }
    extensions.configure<JavaPluginExtension> {
        toolchain.languageVersion.set(JavaLanguageVersion.of(21))
    }
    dependencies {
        // Keep in step with arena/minecraft/server/pin.json.
        "compileOnly"("io.papermc.paper:paper-api:1.21.11-R0.1-SNAPSHOT")
    }
    tasks.withType<JavaCompile> { options.encoding = "UTF-8" }
    tasks.withType<Jar> { archiveVersion.set("") }
}
